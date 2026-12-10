import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ExtensionContext } from "@portable-devshell/extension";
import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
    ExtensionProcessExit,
    ExtensionProcessStartInput,
} from "@portable-devshell/extension/process";

import { AgentExtensionRuntime } from "../../src/builtin/AgentRuntime.ts";
import type {
    AgentProvider,
    AgentProviderHandle,
    AgentProviderWebHandle,
} from "../../src/builtin/provider/AgentProvider.ts";
import {
    AGENT_PROVIDER_HOST_MODULE_ROOT_ENV,
    AGENT_PROVIDER_MODULE_ROOT_ENV,
} from "../../src/provider/AgentProviderModuleResolver.ts";
import {
    PI_WEB_ARCHIVE_FILENAME,
    PiWebServer,
} from "../../src/provider/pi/render/PiWebServer.ts";
import { PI_SDK_ENTRYPOINT_ENV } from "../../src/provider/pi/runtime/Provider.ts";
import { databaseFixture } from "../helpers/Database.ts";
const { createDeterministicTarGz } = (await import(
    new URL("../../../../scripts/package-agent.mjs", import.meta.url).href,
)) as {
    createDeterministicTarGz(
        sourceDir: string,
        outputFile: string,
    ): Promise<void>;
};

const neverClosed = new Promise<void>(() => undefined);

interface MockProcessHandle {
    emitExit(exit: ExtensionProcessExit): void;
    emitStderr(chunk: string): void;
    readonly process: ExtensionManagedProcess;
    readonly terminateSignals: Array<string | undefined>;
}

function createMockProcess(options: {
    exitOnSignal?: string;
} = {}): MockProcessHandle {
    const exitOnSignal = options.exitOnSignal ?? "SIGTERM";
    let closed = false;
    let resolveClosed!: (exit: ExtensionProcessExit) => void;
    const closedPromise = new Promise<ExtensionProcessExit>((resolve) => {
        resolveClosed = resolve;
    });
    const stderrListeners = new Set<(chunk: string) => void>();
    const bufferedStderr: string[] = [];
    const terminateSignals: Array<string | undefined> = [];

    const emitExit = (exit: ExtensionProcessExit) => {
        if (closed) return;
        closed = true;
        stderrListeners.clear();
        resolveClosed(exit);
    };

    const proc: ExtensionManagedProcess = {
        closed: closedPromise,
        onMessage() {
            return () => undefined;
        },
        onStderr(listener) {
            for (const chunk of bufferedStderr) listener(chunk);
            bufferedStderr.length = 0;
            stderrListeners.add(listener);
            return () => stderrListeners.delete(listener);
        },
        onStdout() {
            return () => undefined;
        },
        async send() {
            throw new Error("not used");
        },
        async terminate(signal) {
            terminateSignals.push(signal);
            if (
                exitOnSignal !== "NEVER" &&
                (signal === exitOnSignal || signal === "SIGKILL")
            ) {
                emitExit({ signal: signal ?? "SIGTERM" });
            }
        },
    };

    return {
        emitExit,
        emitStderr(chunk: string) {
            if (stderrListeners.size === 0) {
                bufferedStderr.push(chunk);
                return;
            }
            for (const listener of stderrListeners) listener(chunk);
        },
        process: proc,
        terminateSignals,
    };
}

async function createBuiltStandaloneWebRoot(
    root: string,
    options: { includeSdk?: boolean } = {},
): Promise<{ sdkEntrypoint: string; standaloneServer: string; webRoot: string }> {
    const webRoot = join(root, "web");
    const standaloneDir = join(webRoot, ".next", "standalone");
    const standaloneServer = join(standaloneDir, "server.js");
    await mkdir(standaloneDir, { recursive: true });
    await writeFile(join(webRoot, "package.json"), JSON.stringify({ name: "pi-web" }));
    await writeFile(standaloneServer, "// fake standalone server\n");

    const sdkEntrypoint = join(
        webRoot,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "index.js",
    );
    if (options.includeSdk) {
        await mkdir(join(webRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), {
            recursive: true,
        });
        await writeFile(sdkEntrypoint, "export {};\n");
    }
    return { sdkEntrypoint, standaloneServer, webRoot };
}

async function startReadinessServer(
    port: number,
    expectedPath: string,
    failFirstCount = 0,
): Promise<{ close(): Promise<void>; requests: string[] }> {
    const requests: string[] = [];
    let remainingFailures = failFirstCount;
    const server: Server = createServer((req, res) => {
        requests.push(req.url ?? "");
        if (req.url === expectedPath) {
            if (remainingFailures > 0) {
                remainingFailures -= 1;
                res.statusCode = 503;
                res.end("starting");
                return;
            }
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.statusCode = 404;
        res.end("not found");
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
    });
    return {
        async close() {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
        requests,
    };
}

test("PiWebServer does not import node:child_process (sandbox-safe)", async () => {
    const sourcePath = fileURLToPath(
        new URL("../../src/provider/pi/render/PiWebServer.ts", import.meta.url),
    );
    const source = await readFile(sourcePath, "utf8");
    assert.equal(source.includes("child_process"), false);
});

test("PiWebServer.start wires ExtensionProcessCapability, module resolver, env, readiness, and clean stop", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-web-start-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const { sdkEntrypoint, standaloneServer, webRoot } =
        await createBuiltStandaloneWebRoot(root, { includeSdk: true });

    const previousPassword = process.env.PI_WEB_PASSWORD;
    const previousHome = process.env.PORTABLE_DEVSHELL_HOME;
    const previousCliBin = process.env.DEVSHELL_CLI_BIN;
    process.env.PI_WEB_PASSWORD = "must-not-leak";
    process.env.PORTABLE_DEVSHELL_HOME = join(root, "devshell-home");
    process.env.DEVSHELL_CLI_BIN = "/usr/local/bin/devshell";
    t.after(() => {
        if (previousPassword === undefined) delete process.env.PI_WEB_PASSWORD;
        else process.env.PI_WEB_PASSWORD = previousPassword;
        if (previousHome === undefined) delete process.env.PORTABLE_DEVSHELL_HOME;
        else process.env.PORTABLE_DEVSHELL_HOME = previousHome;
        if (previousCliBin === undefined) delete process.env.DEVSHELL_CLI_BIN;
        else process.env.DEVSHELL_CLI_BIN = previousCliBin;
    });

    const starts: ExtensionProcessStartInput[] = [];
    const mock = createMockProcess();
    let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
    t.after(async () => {
        await httpServer?.close();
    });

    const processes: ExtensionProcessCapability = {
        async start(input) {
            starts.push(input);
            const port = Number(input.environment?.PORT);
            httpServer = await startReadinessServer(
                port,
                "/web/extensions/agent/api/home",
                1,
            );
            return mock.process;
        },
    };

    const hostRoot = join(root, "host-root");
    const adaptPath = join(root, "adapt-index.js");
    const server = await PiWebServer.start({
        adaptExtensionPath: adaptPath,
        basePath: "/web/extensions/agent",
        hostModuleRoot: hostRoot,
        processes,
        webRoot,
    });

    assert.equal(starts.length, 1);
    const startInput = starts[0]!;
    assert.equal(startInput.command, process.execPath);
    assert.equal(startInput.cwd, join(webRoot, ".next", "standalone"));

    const expectedResolverArg = `--import=${pathToFileURL(PiWebServer.resolveProviderModuleResolverPath()).href}`;
    assert.deepEqual(startInput.args, [expectedResolverArg, standaloneServer]);

    const env = startInput.environment!;
    assert.ok(env !== undefined);
    for (const [key, value] of Object.entries(env)) {
        assert.equal(
            typeof value,
            "string",
            `environment.${key} must be a string`,
        );
    }
    assert.equal(env.HOSTNAME, "127.0.0.1");
    assert.equal(env.PI_WEB_BASE_PATH, "/web/extensions/agent");
    assert.equal(env.PI_WEB_TRUST_PROXY, "1");
    assert.equal(env.PI_WEB_NO_OPEN, "1");
    assert.equal(env.PI_WEB_SKIP_VERSION_CHECK, "1");
    assert.equal(env.PI_WEB_PASSWORD, "");
    assert.equal(env[AGENT_PROVIDER_HOST_MODULE_ROOT_ENV], hostRoot);
    assert.equal(env[AGENT_PROVIDER_MODULE_ROOT_ENV], webRoot);
    assert.equal(env.DEVSHELL_PI_ADAPT_EXTENSION, adaptPath);
    assert.equal(env[PI_SDK_ENTRYPOINT_ENV], sdkEntrypoint);
    assert.equal(env.PORTABLE_DEVSHELL_HOME, join(root, "devshell-home"));
    assert.equal(env.DEVSHELL_CLI_BIN, "/usr/local/bin/devshell");

    assert.equal(
        server.upstream.toString(),
        `http://127.0.0.1:${env.PORT}/web/extensions/agent/`,
    );
    assert.equal(server.basePath, "/web/extensions/agent");
    assert.equal(server.isAlive(), true);
    assert.equal(
        httpServer!.requests.filter((url) => url === "/web/extensions/agent/api/home")
            .length,
        2,
    );

    await server.stop();
    assert.equal(server.isAlive(), false);
    assert.deepEqual(mock.terminateSignals, ["SIGTERM"]);
});

test("PiWebServer.start extracts packaged pi-web-standalone.tar.gz into cacheDirectory and resolves SDK from extracted dir", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-web-archive-start-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const standaloneSource = join(root, "standalone-src");
    await mkdir(
        join(
            standaloneSource,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
        ),
        { recursive: true },
    );
    await writeFile(
        join(standaloneSource, "server.js"),
        "// packaged standalone server\n",
        "utf8",
    );
    await writeFile(
        join(
            standaloneSource,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "index.js",
        ),
        "export {};\n",
        "utf8",
    );

    const webRoot = join(root, "web");
    await mkdir(webRoot, { recursive: true });
    await writeFile(
        join(webRoot, "package.json"),
        JSON.stringify({ name: "pi-web" }),
        "utf8",
    );
    await createDeterministicTarGz(
        standaloneSource,
        join(webRoot, PI_WEB_ARCHIVE_FILENAME),
    );

    const cacheDirectory = join(root, "state", "pi-web");
    const starts: ExtensionProcessStartInput[] = [];
    const mock = createMockProcess();
    let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
    t.after(async () => {
        await httpServer?.close();
    });

    const processes: ExtensionProcessCapability = {
        async start(input) {
            starts.push(input);
            const port = Number(input.environment?.PORT);
            httpServer = await startReadinessServer(
                port,
                "/web/extensions/agent/api/home",
            );
            return mock.process;
        },
    };

    const previousSdkEnv = process.env[PI_SDK_ENTRYPOINT_ENV];
    delete process.env[PI_SDK_ENTRYPOINT_ENV];
    t.after(() => {
        if (previousSdkEnv === undefined) delete process.env[PI_SDK_ENTRYPOINT_ENV];
        else process.env[PI_SDK_ENTRYPOINT_ENV] = previousSdkEnv;
    });

    const server = await PiWebServer.start({
        basePath: "/web/extensions/agent",
        cacheDirectory,
        processes,
        webRoot,
    });
    t.after(async () => {
        await server.stop();
    });

    assert.equal(starts.length, 1);
    const startInput = starts[0]!;
    assert.ok(
        startInput.cwd?.startsWith(cacheDirectory),
        `expected cwd (${startInput.cwd}) to be inside cacheDirectory (${cacheDirectory})`,
    );
    const extractedDir = startInput.cwd!;
    const expectedResolverArg = `--import=${pathToFileURL(PiWebServer.resolveProviderModuleResolverPath()).href}`;
    assert.deepEqual(startInput.args, [
        expectedResolverArg,
        join(extractedDir, "server.js"),
    ]);
    assert.equal(
        startInput.environment?.[AGENT_PROVIDER_MODULE_ROOT_ENV],
        extractedDir,
    );
    assert.equal(
        startInput.environment?.[PI_SDK_ENTRYPOINT_ENV],
        join(
            extractedDir,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "index.js",
        ),
    );
});

test("PiWebServer.start detects early exit with stderr tail", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-web-early-exit-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const { webRoot } = await createBuiltStandaloneWebRoot(root);
    const mock = createMockProcess();
    const processes: ExtensionProcessCapability = {
        async start() {
            queueMicrotask(() => {
                mock.emitStderr("ERR_MODULE_NOT_FOUND: missing package\n");
                mock.emitExit({ code: 1 });
            });
            return mock.process;
        },
    };

    await assert.rejects(
        () =>
            PiWebServer.start({
                processes,
                startupTimeoutMs: 5_000,
                webRoot,
            }),
        /Vendored Pi Web exited early \(code 1\): ERR_MODULE_NOT_FOUND: missing package/u,
    );
});

test("PiWebServer.stop falls back to SIGKILL when process ignores SIGTERM", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-web-sigkill-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const { webRoot } = await createBuiltStandaloneWebRoot(root);
    const mock = createMockProcess({ exitOnSignal: "SIGKILL" });
    let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
    t.after(async () => {
        await httpServer?.close();
    });

    const processes: ExtensionProcessCapability = {
        async start(input) {
            const port = Number(input.environment?.PORT);
            httpServer = await startReadinessServer(
                port,
                "/web/extensions/agent/api/home",
            );
            return mock.process;
        },
    };

    const server = await PiWebServer.start({
        processes,
        stopGraceMs: 40,
        webRoot,
    });
    assert.equal(server.isAlive(), true);

    await server.stop();
    assert.equal(server.isAlive(), false);
    assert.deepEqual(mock.terminateSignals, ["SIGTERM", "SIGKILL"]);
});

test("PiWebServer tracks unexpected exit in isAlive()", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-web-crash-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const { webRoot } = await createBuiltStandaloneWebRoot(root);
    const mock = createMockProcess();
    let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
    t.after(async () => {
        await httpServer?.close();
    });

    const processes: ExtensionProcessCapability = {
        async start(input) {
            const port = Number(input.environment?.PORT);
            httpServer = await startReadinessServer(
                port,
                "/web/extensions/agent/api/home",
            );
            return mock.process;
        },
    };

    const server = await PiWebServer.start({ processes, webRoot });
    assert.equal(server.isAlive(), true);

    mock.emitExit({ code: 137 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(server.isAlive(), false);

    // Calling stop() after exit is a no-op.
    await server.stop();
    assert.deepEqual(mock.terminateSignals, []);
});

test("AgentRuntime.webUpstream handles single provider, configured default, and multi-provider fallback to pi", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-web-upstream-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const { webRoot } = await createBuiltStandaloneWebRoot(root);
    const emptyWebRoot = join(root, "unbuilt-web");
    await mkdir(emptyWebRoot, { recursive: true });

    const makeWebProvider = (
        id: string,
        upstreamUrl: string,
        calls: string[],
    ): AgentProvider => ({
        id,
        version: "1.0.0",
        async start(): Promise<AgentProviderHandle> {
            throw new Error("not used");
        },
        async startWeb(): Promise<AgentProviderWebHandle> {
            calls.push(`startWeb:${id}`);
            return {
                closed: neverClosed,
                async stop() {
                    calls.push(`stopWeb:${id}`);
                },
                upstream: new URL(upstreamUrl),
            };
        },
    });

    // 1. Single non-pi provider
    {
        const calls: string[] = [];
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root),
            {
                piWebRoot: emptyWebRoot,
                providers: [
                    makeWebProvider("opencode", "http://127.0.0.1:41001/", calls),
                ],
            },
        );
        t.after(async () => {
            await runtime.dispose();
        });
        const upstream = await runtime.webUpstream();
        assert.equal(upstream?.toString(), "http://127.0.0.1:41001/");
        assert.deepEqual(calls, ["startWeb:opencode"]);
    }

    // 2. Multiple providers WITH explicit default prefers configured default
    {
        const calls: string[] = [];
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root),
            {
                piWebRoot: emptyWebRoot,
                providers: [
                    makeWebProvider("opencode", "http://127.0.0.1:41002/", calls),
                    makeWebProvider("pi", "http://127.0.0.1:41003/", calls),
                ],
                resolveProvider: async () => "opencode",
            },
        );
        t.after(async () => {
            await runtime.dispose();
        });
        const upstream = await runtime.webUpstream();
        assert.equal(upstream?.toString(), "http://127.0.0.1:41002/");
        assert.deepEqual(calls, ["startWeb:opencode"]);
    }

    // 3. Multiple providers WITHOUT default (no resolveProvider) falls back to pi & launches PiWebServer via capability
    {
        const calls: string[] = [];
        const startedInputs: ExtensionProcessStartInput[] = [];
        const mock = createMockProcess();
        let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
        t.after(async () => {
            await httpServer?.close();
        });
        const processes: ExtensionProcessCapability = {
            async start(input) {
                startedInputs.push(input);
                const port = Number(input.environment?.PORT);
                httpServer = await startReadinessServer(
                    port,
                    "/web/extensions/agent/api/home",
                );
                return mock.process;
            },
        };
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root, processes),
            {
                piWebRoot: webRoot,
                providers: [
                    makeWebProvider("opencode", "http://127.0.0.1:41004/", calls),
                    makeWebProvider("pi", "http://127.0.0.1:41005/", calls),
                ],
            },
        );

        const upstream = await runtime.webUpstream();
        assert.equal(startedInputs.length, 1);
        assert.equal(
            upstream?.toString(),
            `http://127.0.0.1:${startedInputs[0]!.environment!.PORT}/web/extensions/agent/`,
        );
        // Second call reuses the live PiWebServer instance
        const second = await runtime.webUpstream();
        assert.equal(second?.toString(), upstream?.toString());
        assert.equal(startedInputs.length, 1);

        await runtime.dispose();
        assert.deepEqual(mock.terminateSignals, ["SIGTERM"]);
    }

    // 4. Multiple providers where resolveProvider throws multiple-provider error falls back to pi
    {
        const calls: string[] = [];
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root),
            {
                piWebRoot: emptyWebRoot,
                providers: [
                    makeWebProvider("opencode", "http://127.0.0.1:41006/", calls),
                    makeWebProvider("pi", "http://127.0.0.1:41007/", calls),
                ],
                resolveProvider: async () => {
                    throw new Error(
                        "Multiple Agent providers are enabled (opencode, pi). Select one with --provider or devshell agent provider default <id>.",
                    );
                },
            },
        );
        t.after(async () => {
            await runtime.dispose();
        });
        const upstream = await runtime.webUpstream();
        assert.equal(upstream?.toString(), "http://127.0.0.1:41007/");
        assert.deepEqual(calls, ["startWeb:pi"]);
    }

    // 5. Multiple non-pi providers without default still throws
    {
        const calls: string[] = [];
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root),
            {
                piWebRoot: emptyWebRoot,
                providers: [
                    makeWebProvider("alpha", "http://127.0.0.1:41008/", calls),
                    makeWebProvider("beta", "http://127.0.0.1:41009/", calls),
                ],
            },
        );
        await assert.rejects(
            () => runtime.webUpstream(),
            /Multiple Agent providers are enabled/u,
        );
    }

    // 6. Zero providers still throws
    {
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root),
            {
                piWebRoot: emptyWebRoot,
                providers: [],
            },
        );
        await assert.rejects(
            () => runtime.webUpstream(),
            /No enabled Agent provider is available/u,
        );
    }

    // 7. Packaged web/pi-web-standalone.tar.gz triggers PiWebServer extraction into stateDirectory/pi-web
    {
        const archivedWebRoot = join(root, "archived-web");
        const standaloneSrc = join(root, "archived-web-src");
        await mkdir(standaloneSrc, { recursive: true });
        await writeFile(join(standaloneSrc, "server.js"), "// archived\n", "utf8");
        await mkdir(archivedWebRoot, { recursive: true });
        await writeFile(
            join(archivedWebRoot, "package.json"),
            JSON.stringify({ name: "pi-web" }),
            "utf8",
        );
        await createDeterministicTarGz(
            standaloneSrc,
            join(archivedWebRoot, PI_WEB_ARCHIVE_FILENAME),
        );

        const startedInputs: ExtensionProcessStartInput[] = [];
        const mock = createMockProcess();
        let httpServer: { close(): Promise<void>; requests: string[] } | undefined;
        t.after(async () => {
            await httpServer?.close();
        });
        const processes: ExtensionProcessCapability = {
            async start(input) {
                startedInputs.push(input);
                const port = Number(input.environment?.PORT);
                httpServer = await startReadinessServer(
                    port,
                    "/web/extensions/agent/api/home",
                );
                return mock.process;
            },
        };
        const runtime = new AgentExtensionRuntime(
            createRuntimeContext(root, processes),
            {
                piWebRoot: archivedWebRoot,
                providers: [
                    makeWebProvider("pi", "http://127.0.0.1:41010/", []),
                ],
            },
        );
        t.after(async () => {
            await runtime.dispose();
        });

        const upstream = await runtime.webUpstream();
        assert.equal(startedInputs.length, 1);
        assert.ok(
            startedInputs[0]!.cwd?.startsWith(join(root, "state", "pi-web")),
            `expected cwd inside state/pi-web, got ${startedInputs[0]!.cwd}`,
        );
        assert.equal(
            upstream?.toString(),
            `http://127.0.0.1:${startedInputs[0]!.environment!.PORT}/web/extensions/agent/`,
        );
    }
});

function createRuntimeContext(
    root: string,
    processes?: ExtensionProcessCapability,
): ExtensionContext {
    return {
        capabilities: {
            database: databaseFixture().capability,
            processes: processes ?? {
                async start() {
                    throw new Error("processes.start not expected");
                },
            },
        },
        generation: "0.1.0-test",
        id: "agent",
        logger: {
            debug() {},
            error() {},
            info() {},
            warn() {},
        },
        paths: {
            codeDirectory: join(root, "code"),
            dataDirectory: join(root, "data"),
            runtimeDirectory: join(root, "runtime"),
            stateDirectory: join(root, "state"),
        },
        register() {},
        version: "0.1.0",
    };
}
