import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";

import type {
    AgentProviderHandle,
    AgentProviderStartContext,
    AgentProviderWebHandle,
    AgentProviderWebStartContext,
} from "../../src/builtin/provider/AgentProvider.ts";
import { AgentProviderRuntimePaths } from "../../src/builtin/provider/AgentProviderRuntimePaths.ts";
import { parseAgentWorkerTarget } from "../../src/builtin/worker/AgentWorkerTarget.ts";
import {
    PI_PROVIDER_VERSION,
    PiAgentProvider,
} from "../../src/provider/pi/runtime/Provider.ts";
import type {
    PiAgentProcessStartOptions,
    PiAgentRuntimeFactory,
} from "../../src/provider/pi/runtime/AgentProcess.ts";
import {
    PI_BOOTSTRAP_VERSION,
    PI_PACKAGE_NAME,
    PiProviderInstaller,
    syncManagedPiInstallation,
} from "../../src/provider/pi/install/ProviderInstaller.ts";

test("Pi provider implementation version is independent from the Pi bootstrap version", () => {
    assert.equal(PI_PROVIDER_VERSION, "0.1.3");
    assert.notEqual(PI_PROVIDER_VERSION, PI_BOOTSTRAP_VERSION);
});

test("Pi provider bootstraps a stable managed install once and preserves later Pi updates", async () => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "devshell-agentd-pi-"));
    try {
        const runtime = new AgentProviderRuntimePaths({
            provider: "pi",
            rootDirectory,
            version: PI_PROVIDER_VERSION,
        });
        const seedRoot = runtime.prefixDirectory;
        const packageRoot = join(
            seedRoot,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
        );
        const entrypoint = join(packageRoot, "dist", "index.js");
        await mkdir(join(packageRoot, "dist"), { recursive: true });
        await writeFile(
            join(seedRoot, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
            "utf8",
        );
        await writeFile(
            join(packageRoot, "package.json"),
            JSON.stringify({
                name: PI_PACKAGE_NAME,
                version: PI_BOOTSTRAP_VERSION,
            }),
            "utf8",
        );
        await writeFile(entrypoint, "export {};\n", "utf8");
        const installer = new PiProviderInstaller({
            version: PI_BOOTSTRAP_VERSION,
        });

        const first = await installer.ensureInstalled(runtime);
        assert.equal(first.version, PI_BOOTSTRAP_VERSION);
        const managedNodeModules = join(
            runtime.installationDirectory,
            "releases",
            PI_BOOTSTRAP_VERSION,
            "node_modules",
        );
        const installedRelative = relative(managedNodeModules, first.entrypoint);
        assert.equal(
            installedRelative === ".." ||
                installedRelative.startsWith(".." + sep) ||
                isAbsolute(installedRelative),
            false,
        );
        assert.notEqual(first.entrypoint, entrypoint);

        const upgradedVersion = "0.99.0";
        const upgradedRoot = join(
            runtime.installationDirectory,
            "releases",
            upgradedVersion,
        );
        await mkdir(upgradedRoot, { recursive: true });
        await writeFile(
            join(upgradedRoot, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
            "utf8",
        );
        const upgradedPackageRoot = join(
            upgradedRoot,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
        );
        const upgradedEntrypoint = join(
            upgradedPackageRoot,
            "dist",
            "index.js",
        );
        await mkdir(join(upgradedPackageRoot, "dist"), { recursive: true });
        await writeFile(
            join(upgradedPackageRoot, "package.json"),
            JSON.stringify({ name: PI_PACKAGE_NAME, version: upgradedVersion }),
            "utf8",
        );
        await writeFile(upgradedEntrypoint, "export {};\n", "utf8");
        await writeFile(
            join(runtime.installationDirectory, "current-version"),
            `${upgradedVersion}\n`,
            "utf8",
        );

        const afterProviderUpgrade = await new PiProviderInstaller({
            version: PI_BOOTSTRAP_VERSION,
        }).ensureInstalled(
            new AgentProviderRuntimePaths({
                provider: "pi",
                rootDirectory,
                version: "9.9.9",
            }),
        );

        assert.equal(afterProviderUpgrade.version, upgradedVersion);
        assert.equal(afterProviderUpgrade.entrypoint, upgradedEntrypoint);
    } finally {
        await rm(rootDirectory, { force: true, recursive: true });
    }
});

test("Pi provider maps each Agent into the shared managed runtime with its injected tool session", async () => {
    const rootDirectory = await mkdtemp(
        join(tmpdir(), "devshell-agentd-pi-session-"),
    );
    try {
        const runtime = new AgentProviderRuntimePaths({
            provider: "pi",
            rootDirectory,
            version: PI_PROVIDER_VERSION,
        });
        const target = parseAgentWorkerTarget("worker-a:/remote/project");
        const context: AgentProviderStartContext = {
            agentId: "ag-pi-test",
            processes: {
                async start() {
                    throw new Error("unused test process capability");
                },
            },
            runtime,
            target,
            tools: toolSession(target),
            web: { basePath: "/agent/" },
        };
        const starts: PiAgentProcessStartOptions[] = [];
        const handle = createProviderHandle();
        const runtimeFactory: PiAgentRuntimeFactory = {
            async start(options) {
                starts.push(options);
                return handle;
            },
            async startWeb() {
                throw new Error("Web start is not expected");
            },
        };
        const provider = new PiAgentProvider({
            installer: {
                async ensureInstalled() {
                    return {
                        agentDirectory: "/managed/state/pi",
                        entrypoint: "/managed/pi/dist/index.js",
                        managedInstallRoot: "/managed/pi",
                        moduleRoot: "/managed/pi",
                        packageRoot: "/managed/pi",
                        version: PI_BOOTSTRAP_VERSION,
                    };
                },
            },
            runtimeFactory,
        });

        const returned = await provider.start(context);

        assert.equal(returned, handle);
        assert.equal(starts.length, 1);
        assert.equal(starts[0]?.runtimeDirectory, runtime.stateDirectory);
        assert.equal(starts[0]?.agentDirectory, "/managed/state/pi");
        assert.equal(starts[0]?.agentId, "ag-pi-test");
        assert.equal(starts[0]?.entrypoint, "/managed/pi/dist/index.js");
        assert.equal(starts[0]?.managedInstallRoot, "/managed/pi");
        assert.deepEqual(starts[0]?.target, target);
        assert.equal(starts[0]?.tools, context.tools);
        assert.equal(
            starts[0]!.localCwd,
            join(runtime.stateDirectory, "agents", "ag-pi-test", "cwd"),
        );
        assert.equal(starts[0]?.webBasePath, "/agent/");
    } finally {
        await rm(rootDirectory, { force: true, recursive: true });
    }
});

test("Pi provider can start its Web hub without creating an Agent session", async () => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "devshell-agentd-pi-web-"));
    try {
        const runtime = new AgentProviderRuntimePaths({
            provider: "pi",
            rootDirectory,
            version: PI_PROVIDER_VERSION,
        });
        const context: AgentProviderWebStartContext = {
            processes: {
                async start() {
                    throw new Error("unused test process capability");
                },
            },
            runtime,
            web: { basePath: "/agent/" },
        };
        const webStarts: unknown[] = [];
        const webHandle: AgentProviderWebHandle = {
            closed: new Promise<void>(() => undefined),
            async stop() {},
            upstream: new URL("http://127.0.0.1:43123/"),
        };
        const runtimeFactory: PiAgentRuntimeFactory = {
            async start() {
                throw new Error("Agent start is not expected");
            },
            async startWeb(options) {
                webStarts.push(options);
                return webHandle;
            },
        };
        const provider = new PiAgentProvider({
            installer: {
                async ensureInstalled() {
                    return {
                        agentDirectory: "/managed/state/pi",
                        entrypoint: "/managed/pi/dist/index.js",
                        managedInstallRoot: "/managed/pi",
                        moduleRoot: "/managed/pi",
                        packageRoot: "/managed/pi",
                        version: PI_BOOTSTRAP_VERSION,
                    };
                },
            },
            runtimeFactory,
        });

        assert.equal(await provider.startWeb?.(context), webHandle);
        assert.deepEqual(webStarts, [
            {
                agentDirectory: "/managed/state/pi",
                entrypoint: "/managed/pi/dist/index.js",
                managedInstallRoot: "/managed/pi",
                moduleRoot: "/managed/pi",
                processes: context.processes,
                runtimeDirectory: runtime.stateDirectory,
                webBasePath: "/agent/",
            },
        ]);
    } finally {
        await rm(rootDirectory, { force: true, recursive: true });
    }
});

test("syncManagedPiInstallation upgrades an existing managed Pi install to the new bootstrap version while preserving state", async () => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "devshell-agentd-pi-sync-"));
    try {
        const runtime = new AgentProviderRuntimePaths({
            provider: "pi",
            rootDirectory,
            version: PI_PROVIDER_VERSION,
        });
        const writeSeed = async (version: string) => {
            const packageRoot = join(
                runtime.prefixDirectory,
                "node_modules",
                "@earendil-works",
                "pi-coding-agent",
            );
            await mkdir(join(packageRoot, "dist"), { recursive: true });
            await writeFile(
                join(runtime.prefixDirectory, "package.json"),
                JSON.stringify({ private: true, type: "module" }),
                "utf8",
            );
            await writeFile(
                join(packageRoot, "package.json"),
                JSON.stringify({
                    exports: { ".": { import: "./dist/index.js" } },
                    name: PI_PACKAGE_NAME,
                    version,
                }),
                "utf8",
            );
            await writeFile(
                join(packageRoot, "dist", "index.js"),
                `export const version = "${version}";\n`,
                "utf8",
            );
        };

        await writeSeed("1.7.0");
        const initial = await new PiProviderInstaller({
            version: "1.7.0",
        }).ensureInstalled(runtime);
        assert.equal(initial.version, "1.7.0");

        const userStateFile = join(initial.agentDirectory, "settings.json");
        await mkdir(initial.agentDirectory, { recursive: true });
        await writeFile(userStateFile, '{"theme":"dark"}\n', "utf8");

        await writeSeed(PI_BOOTSTRAP_VERSION);
        const upgraded = await syncManagedPiInstallation(runtime);
        assert.equal(upgraded.version, PI_BOOTSTRAP_VERSION);
        assert.equal(upgraded.agentDirectory, initial.agentDirectory);

        const reloaded = await new PiProviderInstaller({
            version: PI_BOOTSTRAP_VERSION,
        }).ensureInstalled(runtime);
        assert.equal(reloaded.version, PI_BOOTSTRAP_VERSION);
    } finally {
        await rm(rootDirectory, { force: true, recursive: true });
    }
});

function createProviderHandle(): AgentProviderHandle {
    return {
        closed: new Promise<void>(() => undefined),
        async abort() {},
        async followUp() {},
        async prompt() {},
        async steer() {},
        async stop() {},
    };
}

function toolSession(target: ReturnType<typeof parseAgentWorkerTarget>) {
    return {
        closed: new Promise<void>(() => undefined),
        modelTools: [],
        target,
        tools: [],
        async callTool() {
            return null;
        },
        async close() {},
    };
}
