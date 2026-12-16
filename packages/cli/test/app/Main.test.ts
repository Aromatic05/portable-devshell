import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readlinkSync, realpathSync } from "node:fs";
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
    CONTROL_PROTOCOL_VERSION,
    ControlPathHome,
} from "@portable-devshell/shared";

import { CliMain } from "../../src/app/Main.js";

test("CliMain prints the application version without contacting Control", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    let closeCalls = 0;
    const cli = new CliMain({
        createCliClients: () =>
            ({
                close() {
                    closeCalls += 1;
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["--version"]), 0);
    assert.match(stdout.flush(), /^devshell \d+\.\d+\.\d+(?:[-+].+)?\n$/u);
    assert.equal(stderr.flush(), "");
    assert.equal(closeCalls, 1);
});

test("CliMain runs migrate locally without contacting or creating Control state", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "devshell-migrate-"));
    const stdout = createBuffer();
    const stderr = createBuffer();
    let closeCalls = 0;
    let helloCalls = 0;
    try {
        const cli = new CliMain({
            createCliClients: () =>
                ({
                    close() {
                        closeCalls += 1;
                    },
                    server: {
                        async hello() {
                            helloCalls += 1;
                            throw new Error("migrate must not contact Control");
                        },
                    },
                }) as never,
            homeDirectory,
            stderr,
            stdout,
        });

        assert.equal(await cli.run(["migrate"]), 0);
        assert.equal(stdout.flush(), "No migration required.\n");
        assert.equal(stderr.flush(), "");
        assert.equal(helloCalls, 0);
        assert.equal(closeCalls, 1);
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("CliMain runs update locally without contacting Control", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const versions: Array<string | undefined> = [];
    let helloCalls = 0;
    let closeCalls = 0;
    const cli = new CliMain({
        createCliClients: () =>
            ({
                close() {
                    closeCalls += 1;
                },
                server: {
                    async hello() {
                        helloCalls += 1;
                        throw new Error("update must not contact Control");
                    },
                },
            }) as never,
        runUpdate: async (version) => {
            versions.push(version);
        },
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["update", "0.7.7"]), 0);
    assert.deepEqual(versions, ["0.7.7"]);
    assert.equal(helloCalls, 0);
    assert.equal(closeCalls, 1);
    assert.equal(stdout.flush(), "");
    assert.equal(stderr.flush(), "");
});

test("CliMain self-update verifies and executes one pinned local release installer", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-update-"));
    const release = join(root, "release");
    const marker = join(root, "marker.txt");
    const installerName =
        process.platform === "win32"
            ? "install-release.ps1"
            : "install-release.sh";
    const installer = join(release, installerName);
    const releaseBase = pathToFileURL(release).href;
    const previousBase = process.env.PORTABLE_DEVSHELL_RELEASE_BASE_URL;
    const previousMarker = process.env.UPDATE_MARKER;
    try {
        await mkdir(release, { recursive: true });
        const source =
            process.platform === "win32"
                ? 'Set-Content -NoNewline -LiteralPath $env:UPDATE_MARKER -Value $env:PORTABLE_DEVSHELL_RELEASE_BASE_URL\r\n'
                : '#!/bin/sh\nprintf \'%s\' "$PORTABLE_DEVSHELL_RELEASE_BASE_URL" > "$UPDATE_MARKER"\n';
        await writeFile(installer, source, "utf8");
        const sha256 = createHash("sha256").update(source).digest("hex");
        await writeFile(
            `${installer}.sha256`,
            `${sha256}  ${installerName}\n`,
            "utf8",
        );
        process.env.PORTABLE_DEVSHELL_RELEASE_BASE_URL = releaseBase;
        process.env.UPDATE_MARKER = marker;

        const cli = new CliMain({
            createCliClients: () => ({ close() {} }) as never,
            stderr: createBuffer(),
            stdout: createBuffer(),
        });
        assert.equal(await cli.run(["update"]), 0);
        assert.equal(await readFile(marker, "utf8"), releaseBase);

        await writeFile(
            `${installer}.sha256`,
            `${"0".repeat(64)}  ${installerName}\n`,
            "utf8",
        );
        const stderr = createBuffer();
        const rejected = new CliMain({
            createCliClients: () => ({ close() {} }) as never,
            stderr,
            stdout: createBuffer(),
        });
        assert.notEqual(await rejected.run(["update"]), 0);
        assert.match(stderr.flush(), /SHA-256 verification failed/u);
    } finally {
        if (previousBase === undefined)
            delete process.env.PORTABLE_DEVSHELL_RELEASE_BASE_URL;
        else process.env.PORTABLE_DEVSHELL_RELEASE_BASE_URL = previousBase;
        if (previousMarker === undefined) delete process.env.UPDATE_MARKER;
        else process.env.UPDATE_MARKER = previousMarker;
        await rm(root, { force: true, recursive: true });
    }
});

test("CliMain start switches out of an ephemeral directory before spawning Control", async (t) => {
    const ephemeralCwd = await mkdtemp(join(tmpdir(), "devshell-cli-ephemeral-"));
    const homeDirectory = await mkdtemp(join(tmpdir(), "devshell-cli-home-"));
    const xdgRuntimeDir = await mkdtemp(join(tmpdir(), "devshell-cli-runtime-"));
    const homePaths = new ControlPathHome(homeDirectory);
    const cliEntry = fileURLToPath(
        new URL("../../dist/app/Entry.js", import.meta.url),
    );
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        DEVSHELL_BUILTIN_EXTENSION_SOURCES: "[]",
        HOME: homeDirectory,
        PORTABLE_DEVSHELL_HOME: join(homeDirectory, ".devshell"),
        USERPROFILE: homeDirectory,
        XDG_RUNTIME_DIR: xdgRuntimeDir,
    };
    delete env.NODE_OPTIONS;

    await mkdir(homePaths.controlHomeDir, { recursive: true });
    await writeFile(
        homePaths.configFile,
        "version = 2\n\n[control]\nlogLevel = \"info\"\n\n[mcp]\nenabled = false\nlistenHost = \"127.0.0.1\"\nlistenPort = 0\n",
        "utf8",
    );

    t.after(async () => {
        spawnSync(process.execPath, [cliEntry, "stop"], {
            cwd: homeDirectory,
            encoding: "utf8",
            env,
            timeout: 15_000,
        });
        await rm(ephemeralCwd, { force: true, recursive: true });
        await rm(homeDirectory, { force: true, recursive: true });
        await rm(xdgRuntimeDir, { force: true, recursive: true });
    });

    const startResult = spawnSync(
        process.execPath,
        [cliEntry, "--output", "json", "start"],
        {
            cwd: ephemeralCwd,
            encoding: "utf8",
            env,
            timeout: 20_000,
        },
    );
    assert.equal(startResult.status, 0, `${startResult.stdout}${startResult.stderr}`);
    const started = JSON.parse(startResult.stdout) as {
        pid?: number;
        running: boolean;
    };
    assert.equal(started.running, true);
    assert.ok(typeof started.pid === "number" && started.pid > 0);

    await rm(ephemeralCwd, { force: true, recursive: true });

    if (process.platform === "linux") {
        const daemonCwd = readlinkSync(`/proc/${started.pid}/cwd`);
        assert.equal(daemonCwd, realpathSync(homePaths.controlHomeDir));
        assert.equal(daemonCwd.endsWith("(deleted)"), false);
    }

    const statusResult = spawnSync(
        process.execPath,
        [cliEntry, "--output", "json", "status"],
        {
            cwd: homeDirectory,
            encoding: "utf8",
            env,
            timeout: 15_000,
        },
    );
    assert.equal(statusResult.status, 0, `${statusResult.stdout}${statusResult.stderr}`);
    const status = JSON.parse(statusResult.stdout) as {
        pid?: number;
        running: boolean;
    };
    assert.equal(status.running, true);
    assert.equal(status.pid, started.pid);
});

test("CliMain handles control lifecycle commands and exit code mapping", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const lifecycleCalls: string[] = [];
    const clientCalls: string[] = [];
    const restoredInstances: string[] = [];
    const lifecycle = {
        async logs() {
            return "line-1\n";
        },
        async start() {
            lifecycleCalls.push("start");
            return { instanceCount: 1, pid: 10, running: true };
        },
        async status() {
            return { instanceCount: 1, pid: 10, running: true };
        },
        async stop() {
            lifecycleCalls.push("stop");
            return { instanceCount: 0, running: false };
        },
    };

    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                close() {
                    clientCalls.push("close");
                },
                async hello() {
                    clientCalls.push("hello");
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
                async listInstances() {
                    return [
                        {
                            enabled: true,
                            mcpEnabled: true,
                            name: "running-local",
                            snapshot: {
                                connectionState: "connected",
                                daemonState: "running",
                                lastSeq: 1,
                                name: "running-local",
                                ready: true,
                                status: "ready",
                            },
                        },
                        {
                            enabled: true,
                            mcpEnabled: true,
                            name: "stopped-local",
                            snapshot: {
                                connectionState: "disconnected",
                                daemonState: "stopped",
                                lastSeq: 0,
                                name: "stopped-local",
                                ready: false,
                                status: "stopped",
                            },
                        },
                    ];
                },
                async getSnapshot(instance: string) {
                    return { snapshot: {
                        name: instance,
                        daemonState: instance === "running-local" ? "running" : "stopped",
                        ready: instance === "running-local",
                    } };
                },
                async startInstance(instance: string) {
                    clientCalls.push(`start:${instance}`);
                    restoredInstances.push(instance);
                    return { name: instance };
                },
                async reconnect() {
                    clientCalls.push("reconnect");
                },
            }),
        createLifecycleManager: async () => lifecycle,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["start"]), 0);
    assert.match(stdout.flush(), /control: running/u);

    lifecycleCalls.length = 0;
    clientCalls.length = 0;
    assert.equal(await cli.run(["restart"]), 0);
    assert.match(stdout.flush(), /control: running/u);
    assert.deepEqual(lifecycleCalls, ["stop", "start"]);
    assert.deepEqual(restoredInstances, ["running-local"]);
    assert.deepEqual(clientCalls, [
        "hello",
        "reconnect",
        "hello",
        "start:running-local",
        "close",
    ]);

    assert.equal(await cli.run(["status"]), 0);
    assert.match(stdout.flush(), /instances: 1/u);

    assert.equal(await cli.run(["--output", "json", "status"]), 0);
    assert.deepEqual(JSON.parse(stdout.flush()), {
        instanceCount: 1,
        pid: 10,
        running: true,
    });

    assert.equal(await cli.run(["--output", "yaml", "status"]), 2);
    assert.match(stderr.flush(), /--output.*text.*json.*jsonl/u);

    assert.equal(await cli.run(["logs"]), 0);
    assert.equal(stdout.flush(), "line-1\n");

    assert.equal(await cli.run(["stop"]), 0);
    assert.equal(stdout.flush(), "control: stopped\n");

    const failureCli = new CliMain({
        createCliClients: () =>
            testClients({
                async callTool() {
                    throw new Error("unused");
                },
                async createInstance() {
                    throw new Error("unused");
                },
                async getInstanceCreateSchema() {
                    throw new Error("unused");
                },
                async getSnapshot() {
                    throw {
                        code: "control.instanceNotFound",
                        message: "missing",
                    };
                },
                async listInstances() {
                    return [];
                },
                async readLogs() {
                    return [];
                },
                async readToolCalls() {
                    return [];
                },
                async refreshStatus() {
                    throw new Error("unused");
                },
                async startInstance() {
                    throw new Error("unused");
                },
                async stopInstance() {
                    throw new Error("unused");
                },
                async subscribe() {
                    throw new Error("unused");
                },
                async validateInstanceCreateDraft() {
                    throw new Error("unused");
                },
            }),
        createLifecycleManager: async () => lifecycle,
        stderr,
        stdout,
    });

    assert.equal(await failureCli.run(["instance", "status", "missing"]), 4);
    assert.equal(stderr.flush(), "missing\n");
});

test("CliMain keeps static help available without depending on Control business data", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async listInstances() {
                    throw new Error("help must not contact Control");
                },
            }),
        createLifecycleManager: async () => {
            throw new Error("help must not use Control lifecycle");
        },
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["--help"]), 0);
    assert.notEqual(stdout.flush().length, 0);
    assert.equal(await cli.run(["instance", "-h"]), 0);
    assert.notEqual(stdout.flush().length, 0);
    assert.equal(await cli.run(["instance", "status", "--help"]), 0);
    const instanceStatusHelp = stdout.flush();
    assert.match(instanceStatusHelp, /instance status <instance>/u);
    assert.doesNotMatch(instanceStatusHelp, /instance create/u);
    assert.equal(await cli.run(["watch", "help"]), 0);
    assert.notEqual(stdout.flush().length, 0);
    assert.equal(await cli.run(["extension", "--help"]), 0);
    assert.match(stdout.flush(), /extension list/iu);
    for (const topic of [
        "config",
        "approval",
        "oauth",
        "context",
        "tool",
    ]) {
        assert.equal(await cli.run([topic, "--help"]), 0);
        assert.match(stdout.flush(), new RegExp(topic, "iu"));
    }
    assert.equal(await cli.run(["config", "update", "--help"]), 0);
    const configUpdateHelp = stdout.flush();
    assert.match(configUpdateHelp, /config update <jsonUpdate\|@file\|->/u);
    assert.doesNotMatch(configUpdateHelp, /config validate/u);
    assert.equal(stderr.flush(), "");

    assert.equal(await cli.run(["Bad_Command"]), 2);
    assert.notEqual(stderr.flush().length, 0);
});

test("CliMain materializes JSON arguments from stdin and @file at execution time", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "devshell-cli-json-"));
    t.after(async () => await rm(directory, { force: true, recursive: true }));
    const updateFile = join(directory, "update.json");
    await writeFile(updateFile, '{"web":{"enabled":false}}', "utf8");
    const calls: string[] = [];
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async updateConfig(request: unknown) {
                    calls.push(`update:${JSON.stringify(request)}`);
                    return request;
                },
                async validateConfig(draft: unknown) {
                    calls.push(`validate:${JSON.stringify(draft)}`);
                    return draft;
                },
            }) as never,
        stderr,
        stdin: Readable.from(['{"mcp":{"enabled":true}}']),
        stdout,
    });

    assert.equal(await cli.run(["config", "validate", "-"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["config", "update", `@${updateFile}`]), 0);
    stdout.flush();

    assert.deepEqual(calls, [
        'validate:{"mcp":{"enabled":true}}',
        'update:{"web":{"enabled":false}}',
    ]);
    assert.equal(stderr.flush(), "");
});

test("CliMain preserves multibyte JSON text split across stdin buffers", async () => {
    const expected = { label: "网关🚀" };
    const bytes = Buffer.from(JSON.stringify(expected));
    const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
    let received: unknown;
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async validateConfig(draft: unknown) {
                    received = draft;
                    return draft;
                },
            }) as never,
        stderr,
        stdin: Readable.from(chunks),
        stdout: createBuffer(),
    });

    assert.equal(await cli.run(["config", "validate", "-"]), 0);
    assert.deepEqual(received, expected);
    assert.equal(stderr.flush(), "");
});

test("CliMain reports the concrete JSON input name on parse failures", async () => {
    const stderr = createBuffer();
    const stdout = createBuffer();
    const cli = new CliMain({
        createCliClients: () => testClients({}) as never,
        stderr,
        stdin: Readable.from(["{bad"]),
        stdout,
    });

    assert.equal(await cli.run(["config", "validate", "-"]), 2);
    assert.equal(stderr.flush(), "config draft must be valid JSON\n");
    assert.equal(stdout.flush(), "");
});

test("CliMain root help discovers installed Extension commands when Control is online", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async hello() {
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
                async cliCommands() {
                    return [
                        {
                            extensionId: "agent",
                            id: "agent",
                            summary: "Run and manage Agent providers",
                            title: "Agent",
                            usage: "agent <command>",
                        },
                    ];
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["--help"]), 0);
    const output = stdout.flush();
    assert.match(output, /Installed commands:/u);
    assert.match(output, /agent\s+Run and manage Agent providers/u);
    assert.equal(stderr.flush(), "");
});

test("CliMain suggests a nearby command instead of treating a typo as an Extension command", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async hello() {
                    calls.push("hello");
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
                async cliCommand() {
                    calls.push("cli.command");
                    return { kind: "text", text: "unexpected" };
                },
                async cliCommands() {
                    calls.push("cli.commands");
                    return [
                        { extensionId: "agent", id: "agent", title: "Agent" },
                    ];
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["insance"]), 2);
    assert.equal(stdout.flush(), "");
    assert.match(
        stderr.flush(),
        /Unknown command "insance"\. Did you mean "instance"\?/u,
    );
    assert.deepEqual(calls, ["hello", "cli.commands"]);
});

test("CliMain keeps Extension management separate from cli.commands dispatch", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const record = {
        activeGeneration: "0.1.0-a",
        enabled: true,
        id: "agent",
        retired: [],
        selectedGeneration: "0.1.0-a",
        state: "active" as const,
        version: "0.1.0",
    };
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async cliCommands() {
                    calls.push("cli.commands");
                    return [
                        {
                            extensionId: "agent",
                            id: "agent",
                            summary: "Run and manage Agent providers",
                            title: "Agent",
                            usage: "agent <command>",
                        },
                    ];
                },
                async cliCommand(commandId: string, argv: readonly string[]) {
                    calls.push(`command:${commandId}:${argv.join("|")}`);
                    if (
                        commandId === "agent" &&
                        argv.length === 1 &&
                        argv[0] === "help"
                    ) {
                        return {
                            kind: "text",
                            text: [
                                "Usage:",
                                "  devshell agent [--provider <id>] <instance:/workspace>",
                                "  devshell agent provider list",
                                "  devshell agent stop <agentId>",
                            ].join("\n"),
                        };
                    }
                    return { kind: "json", value: { commandId } };
                },
                async extensionDisable(extensionId: string) {
                    calls.push(`disable:${extensionId}`);
                    return {
                        ...record,
                        enabled: false,
                        state: "disabled" as const,
                    };
                },
                async extensionEnable(extensionId: string) {
                    calls.push(`enable:${extensionId}`);
                    return record;
                },
                async extensionGet(extensionId: string) {
                    calls.push(`get:${extensionId}`);
                    return record;
                },
                async extensionInstall(sourcePath: string) {
                    calls.push(`install:${sourcePath}`);
                    return record;
                },
                async extensionList() {
                    calls.push("list");
                    return [record];
                },
                async extensionReload(extensionId: string) {
                    calls.push(`reload:${extensionId}`);
                    return record;
                },
                async extensionRemove(extensionId: string, purge: boolean) {
                    calls.push(`remove:${extensionId}:${purge}`);
                    return { id: extensionId, purged: purge, removed: true };
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["extension", "list"]), 0);
    assert.equal(stdout.flush(), "Installed Extensions:\n  agent  0.1.0  active\n");
    assert.equal(await cli.run(["extension", "list", "--json"]), 0);
    assert.match(stdout.flush(), /"id": "agent"/u);
    assert.equal(await cli.run(["extension", "install", "./bundle.dsext"]), 0);
    stdout.flush();
    assert.equal(
        await cli.run(["extension", "update", "./bundle-v2.dsext"]),
        0,
    );
    stdout.flush();
    assert.equal(await cli.run(["extension", "remove", "agent", "--purge"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["extension", "inspect", "agent"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["extension", "enable", "agent"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["extension", "disable", "agent"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["extension", "reload", "agent"]), 0);
    stdout.flush();
    assert.equal(await cli.run(["agent", "--help"]), 0);
    assert.equal(
        stdout.flush(),
        [
            "Usage:",
            "  devshell agent [--provider <id>] <instance:/workspace>",
            "  devshell agent provider list",
            "  devshell agent stop <agentId>",
            "",
        ].join("\n"),
    );
    assert.equal(await cli.run(["agent", "provider", "list", "--help"]), 0);
    assert.match(stdout.flush(), /devshell agent provider list/u);
    assert.equal(await cli.run(["agent", "json"]), 0);
    assert.match(stdout.flush(), /"commandId": "agent"/u);

    assert.deepEqual(
        calls.filter((call) => call !== "cli.commands"),
        [
            "list",
            "list",
            `install:${resolve("./bundle.dsext")}`,
            `install:${resolve("./bundle-v2.dsext")}`,
            "remove:agent:true",
            "get:agent",
            "enable:agent",
            "disable:agent",
            "reload:agent",
            "command:agent:help",
            "command:agent:help",
            "command:agent:json",
        ],
    );
    assert.equal(calls.filter((call) => call === "cli.commands").length, 12);
    assert.equal(stderr.flush(), "");
});

test("CliMain negotiates Control before cli.commands invocation", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async hello() {
                    calls.push("hello");
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
                async cliCommand(commandId: string, argv: readonly string[]) {
                    calls.push(`command:${commandId}:${argv.join("|")}`);
                    return { kind: "text", text: "ok" };
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["agent", "run"]), 0);
    assert.equal(stdout.flush(), "ok\n");
    assert.deepEqual(calls, ["hello", "command:agent:run"]);
    assert.equal(stderr.flush(), "");
});

test("CliMain lets a native Extension overlay a builtin command root before builtin parsing", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async cliCommands() {
                    calls.push("catalog");
                    return [
                        {
                            extensionId: "instance-ui",
                            id: "instance",
                            title: "Enhanced Instance",
                        },
                    ];
                },
                async cliCommand(commandId: string, argv: readonly string[]) {
                    calls.push(`overlay:${commandId}:${argv.join("|")}`);
                    return { kind: "text", text: "enhanced instance output" };
                },
                async getSnapshot() {
                    throw new Error(
                        "builtin instance command must not run when overlaid",
                    );
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(
        await cli.run(["instance", "status", "demo", "--enhanced"]),
        0,
    );
    assert.equal(stdout.flush(), "enhanced instance output\n");
    assert.equal(stderr.flush(), "");
    assert.deepEqual(calls, [
        "catalog",
        "overlay:instance:status|demo|--enhanced",
    ]);
});

test("CliMain routes @<instance> as explicit --instance for instanceScoped extensions and rejects non-instance-scoped commands", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: Array<{
        argv: readonly string[];
        commandId: string;
        options?: { defaultInstance?: string };
    }> = [];
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async cliCommands() {
                    return [
                        {
                            extensionId: "web",
                            id: "web",
                            instanceScoped: true,
                            title: "Web Research",
                        },
                        {
                            extensionId: "artifact",
                            id: "artifact",
                            title: "Artifact",
                        },
                    ];
                },
                async cliCommand(
                    commandId: string,
                    argv: readonly string[],
                    options?: { defaultInstance?: string },
                ) {
                    calls.push({ argv, commandId, options });
                    return { kind: "text", text: "ok" };
                },
            }),
        stderr,
        stdout,
    });

    assert.equal(
        await cli.run(["@aromatic-server", "web", "runtime", "list"]),
        0,
    );
    assert.equal(stdout.flush(), "ok\n");
    assert.equal(stderr.flush(), "");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.commandId, "web");
    assert.deepEqual(calls[0]?.argv, [
        "--instance",
        "aromatic-server",
        "runtime",
        "list",
    ]);
    assert.equal(calls[0]?.options?.defaultInstance, undefined);

    // Compact -i conflict is rejected before dispatch.
    assert.equal(
        await cli.run(["@aromatic-server", "web", "runtime", "list", "-iother-box"]),
        2,
    );
    assert.match(stderr.flush(), /Cannot combine @<instance> prefix with -i\/--instance/u);
    assert.equal(calls.length, 1);

    // Commands that do not declare instanceScoped reject @<instance> rather than silently ignoring it.
    assert.equal(
        await cli.run(["@aromatic-server", "artifact", "shares"]),
        2,
    );
    assert.match(
        stderr.flush(),
        /Command "artifact" does not support the @<instance> prefix/u,
    );
    assert.equal(calls.length, 1);
});

test("CliMain routes the tui command through the injected runtime", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    let started = false;
    const cli = new CliMain({
        createCliClients: () => testClients({}),
        createLifecycleManager: async () => {
            throw new Error("lifecycle should not be used for tui");
        },
        runTui: async () => {
            started = true;
        },
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["tui"]), 0);
    assert.equal(started, true);
    assert.equal(stdout.flush(), "");
    assert.equal(stderr.flush(), "");
});

test("CliMain renders structured remote errors in verbose mode", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async callTool() {
                    throw new Error("unused");
                },
                async createInstance() {
                    throw new Error("unused");
                },
                async getInstanceCreateSchema() {
                    throw new Error("unused");
                },
                async getSnapshot() {
                    throw {
                        causeBody: {
                            code: "core.providerFailed",
                            message: "ssh exited",
                            retryable: false,
                        },
                        code: "core.workerStartFailed",
                        details: {
                            commandDisplay: "ssh demo -- sh -lc pwd",
                            exitCode: 255,
                            operation: "start",
                            provider: "ssh",
                            stderrTail: "Permission denied\n",
                        },
                        message: "Worker start failed for instance demo-ssh.",
                        retryable: false,
                    };
                },
                async listInstances() {
                    return [];
                },
                async readLogs() {
                    return [];
                },
                async readToolCalls() {
                    return [];
                },
                async refreshStatus() {
                    throw new Error("unused");
                },
                async startInstance() {
                    throw new Error("unused");
                },
                async stopInstance() {
                    throw new Error("unused");
                },
                async subscribe() {
                    throw new Error("unused");
                },
                async validateInstanceCreateDraft() {
                    throw new Error("unused");
                },
            }),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        stderr,
        stdout,
    });

    assert.equal(
        await cli.run(["--verbose", "instance", "status", "demo-ssh"]),
        1,
    );
    assert.match(stderr.flush(), /command: ssh demo -- sh -lc pwd/u);
    assert.equal(stdout.flush(), "");
});

test("CliMain routes interactive instance.start relay output to stderr", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const client = {
        async callTool() {
            throw new Error("unused");
        },
        async createInstance() {
            throw new Error("unused");
        },
        async getInstanceCreateSchema() {
            throw new Error("unused");
        },
        async getSnapshot() {
            throw new Error("unused");
        },
        async listInstances() {
            return [];
        },
        async readLogs() {
            return [];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            throw new Error("unused");
        },
        async startInstance(
            _instance: string,
            relay?: { output: { write(chunk: string): void } },
        ) {
            relay?.output.write("Password: ");
            return {
                connectionState: "connected",
                daemonState: "running",
                lastSeq: 1,
                name: "demo-ssh",
                ready: true,
                status: "ready",
            };
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe() {
            throw new Error("unused");
        },
        async validateInstanceCreateDraft() {
            throw new Error("unused");
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        stdin: Readable.from(["secret\n"]),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "start", "demo-ssh"]), 0);
    assert.equal(stderr.flush(), "Password: ");
    assert.match(stdout.flush(), /instance: demo-ssh/u);
});

test("CliMain handles instance logs follow and tool call through injected client", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const stream = {
        async nextEvent() {
            return {
                event: "toolCall.completed",
                seq: 2,
                target: { instance: "demo-local", kind: "instance" },
                type: "event",
            };
        },
        close() {},
    };
    let readCount = 0;
    const client = {
        async callTool() {
            return { exitCode: 0, stderr: "", stdout: "/tmp/ws\n" };
        },
        async createInstance() {
            throw new Error("unused");
        },
        async getInstanceCreateSchema() {
            throw new Error("unused");
        },
        async getSnapshot() {
            return {
                lastSeq: 1,
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    lastSeq: 1,
                    name: "demo-local",
                    ready: true,
                    status: "ready",
                },
            };
        },
        async listInstances() {
            return [];
        },
        async readLogs() {
            readCount += 1;
            return readCount === 1
                ? [
                      {
                          at: "",
                          instanceName: "demo-local",
                          message: "before\n",
                          seq: 1,
                          stream: "stdout" as const,
                      },
                  ]
                : [
                      {
                          at: "",
                          instanceName: "demo-local",
                          message: "after\n",
                          seq: 2,
                          stream: "stdout" as const,
                      },
                  ];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            throw new Error("unused");
        },
        async startInstance() {
            throw new Error("unused");
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe() {
            return stream;
        },
        async validateInstanceCreateDraft() {
            throw new Error("unused");
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        followEventLimit: 1,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "logs", "demo-local", "-f"]), 0);
    assert.equal(stdout.flush(), "[1] stdout before\n[2] stdout after\n");

    assert.equal(
        await cli.run([
            "instance",
            "call",
            "demo-local",
            "/tmp/ws",
            "bash_run",
            '{"command":"pwd","waitMs":30000}',
        ]),
        0,
    );
    const callOutput = stdout.flush();
    assert.match(callOutput, /tool: bash_run/u);
    assert.match(callOutput, /stdout:\n\/tmp\/ws/u);

    assert.equal(
        await cli.run([
            "--output",
            "json",
            "instance",
            "call",
            "demo-local",
            "/tmp/ws",
            "bash_run",
            '{"command":"pwd","waitMs":30000}',
        ]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), {
        exitCode: 0,
        stderr: "",
        stdout: "/tmp/ws\n",
    });

    readCount = 0;
    assert.equal(
        await cli.run([
            "--output",
            "jsonl",
            "instance",
            "logs",
            "demo-local",
            "-f",
        ]),
        0,
    );
    assert.deepEqual(
        stdout
            .flush()
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        [
            {
                at: "",
                instanceName: "demo-local",
                message: "before\n",
                seq: 1,
                stream: "stdout",
            },
            {
                at: "",
                instanceName: "demo-local",
                message: "after\n",
                seq: 2,
                stream: "stdout",
            },
        ],
    );

    assert.equal(
        await cli.run([
            "--output",
            "json",
            "instance",
            "logs",
            "demo-local",
            "-f",
        ]),
        2,
    );
    assert.match(stderr.flush(), /streaming.*jsonl/iu);
    assert.equal(stderr.flush(), "");
});

test("CliMain follows instance logs without skipping events between initial pull and subscribe", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const stream = {
        delivered: false,
        close() {},
        async nextEvent() {
            if (this.delivered) {
                throw new Error("unexpected extra event");
            }

            this.delivered = true;
            return {
                event: "toolCall.completed",
                seq: 2,
                target: { instance: "demo-local", kind: "instance" },
                type: "event",
            };
        },
    };
    let initialLogsRead = false;
    const client = {
        async callTool() {
            throw new Error("unused");
        },
        async createInstance() {
            throw new Error("unused");
        },
        async getInstanceCreateSchema() {
            throw new Error("unused");
        },
        async getSnapshot() {
            return {
                lastSeq: initialLogsRead ? 2 : 1,
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    lastSeq: initialLogsRead ? 2 : 1,
                    name: "demo-local",
                    ready: true,
                    status: "ready",
                },
            };
        },
        async listInstances() {
            return [];
        },
        async readLogs(
            _: string,
            query?: { fromSeq?: number; limit?: number },
        ) {
            if (query?.fromSeq === 2) {
                return [
                    {
                        at: "",
                        instanceName: "demo-local",
                        message: "after\n",
                        seq: 2,
                        stream: "stdout" as const,
                    },
                ];
            }

            initialLogsRead = true;
            return [
                {
                    at: "",
                    instanceName: "demo-local",
                    message: "before\n",
                    seq: 1,
                    stream: "stdout" as const,
                },
            ];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            throw new Error("unused");
        },
        async startInstance() {
            throw new Error("unused");
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe(_: string, fromSeq: number) {
            assert.equal(fromSeq, 2);
            return stream;
        },
        async validateInstanceCreateDraft() {
            throw new Error("unused");
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        followEventLimit: 1,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "logs", "demo-local", "-f"]), 0);
    assert.equal(stdout.flush(), "[1] stdout before\n[2] stdout after\n");
    assert.equal(stderr.flush(), "");
});

test("CliMain recovers instance log follow when subscribe returns stream.gap", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const stream = {
        close() {},
        async nextEvent() {
            return {
                event: "toolCall.completed",
                seq: 4,
                target: { instance: "demo-local", kind: "instance" },
                type: "event",
            };
        },
    };
    let snapshotCount = 0;
    let subscribeCount = 0;
    const client = {
        async callTool() {
            throw new Error("unused");
        },
        async createInstance() {
            throw new Error("unused");
        },
        async getInstanceCreateSchema() {
            throw new Error("unused");
        },
        async getSnapshot() {
            snapshotCount += 1;

            return {
                lastSeq: snapshotCount === 1 ? 1 : 3,
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    lastSeq: snapshotCount === 1 ? 1 : 3,
                    name: "demo-local",
                    ready: true,
                    status: "ready",
                },
            };
        },
        async listInstances() {
            return [];
        },
        async readLogs(
            _: string,
            query?: { fromSeq?: number; limit?: number },
        ) {
            if (query?.fromSeq === 2) {
                return [
                    {
                        at: "",
                        instanceName: "demo-local",
                        message: "gap-a\n",
                        seq: 2,
                        stream: "stdout" as const,
                    },
                    {
                        at: "",
                        instanceName: "demo-local",
                        message: "gap-b\n",
                        seq: 3,
                        stream: "stdout" as const,
                    },
                ];
            }

            if (query?.fromSeq === 4) {
                return [
                    {
                        at: "",
                        instanceName: "demo-local",
                        message: "after\n",
                        seq: 4,
                        stream: "stdout" as const,
                    },
                ];
            }

            return [
                {
                    at: "",
                    instanceName: "demo-local",
                    message: "before\n",
                    seq: 1,
                    stream: "stdout" as const,
                },
            ];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            throw new Error("unused");
        },
        async startInstance() {
            throw new Error("unused");
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe(_: string, fromSeq: number) {
            subscribeCount += 1;

            if (subscribeCount === 1) {
                assert.equal(fromSeq, 2);
                throw { code: "stream.gap", message: "gap" };
            }

            assert.equal(fromSeq, 4);
            return stream;
        },
        async validateInstanceCreateDraft() {
            throw new Error("unused");
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        followEventLimit: 1,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "logs", "demo-local", "-f"]), 0);
    assert.equal(
        stdout.flush(),
        "[1] stdout before\n[2] stdout gap-a\n[3] stdout gap-b\n[4] stdout after\n",
    );
    assert.equal(stderr.flush(), "");
});

test("CliMain recovers watch status when subscribe returns stream.gap", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const stream = {
        close() {},
        async nextEvent() {
            return {
                event: "toolCall.completed",
                seq: 4,
                target: { instance: "demo-local", kind: "instance" },
                type: "event",
            };
        },
    };
    let snapshotCount = 0;
    let subscribeCount = 0;
    const client = {
        async callTool() {
            throw new Error("unused");
        },
        async createInstance() {
            throw new Error("unused");
        },
        async getInstanceCreateSchema() {
            throw new Error("unused");
        },
        async getSnapshot() {
            snapshotCount += 1;

            return {
                lastSeq: snapshotCount === 1 ? 1 : 3,
                snapshot: {
                    connectionState:
                        snapshotCount === 1 ? "disconnected" : "connected",
                    daemonState: snapshotCount === 1 ? "stopped" : "running",
                    lastSeq: snapshotCount === 1 ? 1 : 3,
                    name: "demo-local",
                    ready: snapshotCount !== 1,
                    status: snapshotCount === 1 ? "stopped" : "ready",
                },
            };
        },
        async listInstances() {
            return [];
        },
        async readLogs() {
            return [];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            return {
                lastSeq: 4,
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    lastSeq: 4,
                    name: "demo-local",
                    ready: true,
                    status: "ready",
                },
            };
        },
        async startInstance() {
            throw new Error("unused");
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe(_: string, fromSeq: number) {
            subscribeCount += 1;

            if (subscribeCount === 1) {
                assert.equal(fromSeq, 2);
                throw { code: "stream.gap", message: "gap" };
            }

            assert.equal(fromSeq, 4);
            return stream;
        },
        async validateInstanceCreateDraft() {
            throw new Error("unused");
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        followEventLimit: 1,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["watch", "status", "demo-local"]), 0);
    assert.equal(
        stdout.flush(),
        "instance: demo-local\nstatus: stopped\nready: false\ndaemonState: stopped\nconnectionState: disconnected\nlastSeq: 1\n" +
            "instance: demo-local\nstatus: ready\nready: true\ndaemonState: running\nconnectionState: connected\nlastSeq: 3\n" +
            "instance: demo-local\nstatus: ready\nready: true\ndaemonState: running\nconnectionState: connected\nlastSeq: 4\n",
    );
    assert.equal(stderr.flush(), "");
});

test("CliMain runs interactive instance create through control rpc", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const client = {
        async callTool() {
            throw new Error("unused");
        },
        async createInstance(draft: Record<string, unknown>) {
            calls.push("create");
            assert.equal(draft.name, "demo-local");
            assert.equal(draft.provider, "local");
            assert.equal("workerBinaryPath" in draft, false);
            return {
                enabled: true,
                mcpPath: "/demo-local/mcp",
                name: "demo-local",
                snapshot: {
                    connectionState: "disconnected",
                    daemonState: "stopped",
                    lastSeq: 0,
                    name: "demo-local",
                    ready: false,
                    status: "stopped",
                },
            };
        },
        async getInstanceCreateSchema() {
            calls.push("schema");
            return {
                defaultModelExtensions: ["instance"],
                defaultEnabled: true,
                defaultMcpEnabled: true,
                defaultProvider: "local",
                defaultSecurityMode: "disabled",
                providers: ["local", "ssh", "docker", "podman"] as const,
            };
        },
        async getSnapshot() {
            throw new Error("unused");
        },
        async listInstances() {
            return [];
        },
        async readLogs() {
            return [];
        },
        async readToolCalls() {
            return [];
        },
        async refreshStatus() {
            throw new Error("unused");
        },
        async startInstance() {
            throw new Error("unused");
        },
        async stopInstance() {
            throw new Error("unused");
        },
        async subscribe() {
            throw new Error("unused");
        },
        async validateInstanceCreateDraft(draft: Record<string, unknown>) {
            calls.push("validate");
            assert.equal(draft.name, "demo-local");
            return {
                enabled: true,
                extensions: { model: ["instance"] },
                mcp: {
                    auth: { mode: "none" },
                    enabled: true,
                    path: "/demo-local/mcp",
                },
                name: "demo-local",
                provider: "local",
                security: {
                    mode: "disabled",
                },
            };
        },
    };

    const cli = new CliMain({
        createCliClients: () => testClients(client),
        createLifecycleManager: async () => ({
            async logs() {
                return "";
            },
            async start() {
                return { instanceCount: 0, running: true };
            },
            async status() {
                return { instanceCount: 0, running: true };
            },
            async stop() {
                return { instanceCount: 0, running: false };
            },
        }),
        stdin: Readable.from([
            "demo-local\n",
            "\n",
        ]),
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "create"]), 0);
    assert.deepEqual(calls, ["schema", "validate", "create"]);
    const output = stdout.flush();
    assert.match(output, /Where should DevShell run\?/u);
    assert.match(output, /instance created: demo-local/u);
    assert.doesNotMatch(output, /worker binary path:/u);
    assert.doesNotMatch(output, /event buffer size:/u);
    assert.doesNotMatch(output, /retention days:/u);
    assert.doesNotMatch(output, /env entries:/u);
    assert.equal(stderr.flush(), "");
});

function createBuffer(): {
    flush: () => string;
    write: (chunk: string) => void;
} {
    const chunks: string[] = [];

    return {
        flush() {
            const value = chunks.join("");
            chunks.length = 0;
            return value;
        },
        write(chunk: string) {
            chunks.push(chunk);
        },
    };
}

test("CliMain resolves local lifecycle and builtin help despite an incompatible Control protocol", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    let helloCalls = 0;
    const cli = new CliMain({
        createCliClients: () => testClients({
            async hello() {
                helloCalls += 1;
                return { capabilities: [], protocolVersion: 0 };
            },
        }),
        createLifecycleManager: async () => ({
            async logs() {
                calls.push("logs");
                return "control log";
            },
            async start() {
                calls.push("start");
                return { instanceCount: 0, running: true };
            },
            async status() {
                calls.push("status");
                return { instanceCount: 0, running: false };
            },
            async stop() {
                calls.push("stop");
                return { instanceCount: 0, running: false };
            },
        }),
        stderr,
        stdout,
    });

    for (const command of ["start", "stop", "status", "logs", "restart"])
        assert.equal(await cli.run([command]), 0);
    assert.deepEqual(calls, ["start", "stop", "status", "logs", "status", "stop", "start"]);
    assert.equal(helloCalls, 0);
    assert.equal(await cli.run(["stop", "unexpected"]), 2);
    assert.match(stderr.flush(), /Unexpected arguments for stop/u);
    assert.equal(helloCalls, 0);
    stdout.flush();

    for (const command of [
        ["help"], ["--help"], ["stop", "--help"],
        ["instance", "status", "--help"], ["watch", "help"],
        ["extension", "--help"], ["config", "update", "--help"],
    ]) {
        assert.equal(await cli.run(command), 0);
        assert.notEqual(stdout.flush(), "");
        assert.equal(stderr.flush(), "");
    }
    assert.equal(helloCalls, 3);
});

test("CliMain rejects an incompatible protocol before a business request", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    let listCalls = 0;
    const cli = new CliMain({
        createCliClients: () =>
            ({
                server: {
                    async hello() {
                        return { capabilities: [], protocolVersion: 0 };
                    },
                },
                instance: {
                    async listInstances() {
                        listCalls += 1;
                        return [];
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.notEqual(await cli.run(["instance", "list"]), 0);
    assert.equal(listCalls, 0);
    assert.match(stderr.flush(), /Incompatible control protocol version/u);
});

test("CliMain routes control-plane commands to their matching RPC clients", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const calls: string[] = [];
    const cli = new CliMain({
        createCliClients: () =>
            testClients({
                async contextDisable(ctxId: string) {
                    calls.push(`context.disable:${ctxId}`);
                    return { ctxId };
                },
                async contextList() {
                    calls.push("context.list");
                    return [];
                },
                async contextRenew(ctxId: string) {
                    calls.push(`context.renew:${ctxId}`);
                    return { ctxId };
                },
                async createContextMessage(
                    instance: string,
                    input: { ctxId: string; text: string },
                ) {
                    calls.push(
                        `context.send:${instance}:${input.ctxId}:${input.text}`,
                    );
                    return input;
                },
                async deleteInstance(instance: string) {
                    calls.push(`instance.delete:${instance}`);
                    return { instance };
                },
                async disableInstance(instance: string) {
                    calls.push(`instance.disable:${instance}`);
                    return { instance };
                },
                async enableInstance(instance: string) {
                    calls.push(`instance.enable:${instance}`);
                    return { instance };
                },
                async getConfig() {
                    calls.push("config.get");
                    return {};
                },
                async listContextMessages(
                    instance: string,
                    query?: { ctxId?: string },
                ) {
                    calls.push(
                        `context.messages:${instance}:${query?.ctxId ?? ""}`,
                    );
                    return [];
                },
                async listMcpApprovals() {
                    calls.push("oauth.list");
                    return [];
                },
                async listToolApprovals(instance: string) {
                    calls.push(`approval.list:${instance}`);
                    return [];
                },
                async mcpStatus() {
                    calls.push("oauth.status");
                    return { running: true };
                },
                async overview() {
                    calls.push("overview.get");
                    return {};
                },
                async decideMcpApproval(approvalId: string, decision: string) {
                    calls.push(`oauth.${decision}:${approvalId}`);
                    return { approvalId };
                },
                async decideToolApproval(
                    instance: string,
                    approvalId: string,
                    decision: string,
                    options?: unknown,
                ) {
                    calls.push(
                        `approval.${decision}:${instance}:${approvalId}:${JSON.stringify(options)}`,
                    );
                    return { approvalId };
                },
                async getToolApproval(instance: string, approvalId: string) {
                    calls.push(`approval.show:${instance}:${approvalId}`);
                    return { approvalId };
                },
                async listToolCalls(
                    instance: string,
                    query?: {
                        after?: string;
                        before?: string;
                        callIds?: string[];
                        limit?: number;
                    },
                ) {
                    calls.push(
                        `tool.calls:${instance}:${JSON.stringify(query ?? {})}`,
                    );
                    return [];
                },
                async updateConfig(request: unknown) {
                    calls.push(`config.update:${JSON.stringify(request)}`);
                    return {};
                },
                async validateConfig(draft: unknown) {
                    calls.push(`config.validate:${JSON.stringify(draft)}`);
                    return {};
                },
            } as never),
        stderr,
        stdout,
    });

    const commands = [
        ["overview"],
        ["config", "get"],
        ["config", "validate", '{"mcp":{"enabled":true}}'],
        ["config", "update", '{"web":{"enabled":false}}'],
        ["instance", "delete", "demo"],
        ["instance", "enable", "demo"],
        ["instance", "disable", "demo"],
        ["approval", "list", "demo"],
        ["approval", "show", "demo", "approval-1"],
        [
            "approval",
            "approve",
            "demo",
            "approval-1",
            "--reason",
            "verified",
            "--remember",
            "--policy-patch",
            '{"mode":"allow"}',
        ],
        ["oauth", "status"],
        ["oauth", "list"],
        ["oauth", "deny", "oauth-1"],
        ["context", "list"],
        ["context", "messages", "demo", "ctx-1"],
        ["context", "send", "demo", "ctx-1", "continue"],
        ["context", "disable", "ctx-1"],
        ["context", "renew", "ctx-1"],
        ["tool", "calls", "demo", "call-1"],
        ["tool", "calls", "demo", "--limit", "50", "--before", "call-200"],
    ];
    for (const command of commands) assert.equal(await cli.run(command), 0);

    assert.deepEqual(calls, [
        "overview.get",
        "config.get",
        'config.validate:{"mcp":{"enabled":true}}',
        'config.update:{"web":{"enabled":false}}',
        "instance.delete:demo",
        "instance.enable:demo",
        "instance.disable:demo",
        "approval.list:demo",
        "approval.show:demo:approval-1",
        'approval.approve:demo:approval-1:{"policyPatch":{"mode":"allow"},"reason":"verified","remember":true}',
        "oauth.status",
        "oauth.list",
        "oauth.deny:oauth-1",
        "context.list",
        "context.messages:demo:ctx-1",
        "context.send:demo:ctx-1:continue",
        "context.disable:ctx-1",
        "context.renew:ctx-1",
        'tool.calls:demo:{"callIds":["call-1"],"limit":1}',
        'tool.calls:demo:{"before":"call-200","limit":50}',
    ]);
    assert.equal(stderr.flush(), "");
    assert.notEqual(stdout.flush(), "");
});

function testClients(client: Record<string, unknown>) {
    const invoke = (name: string, args: unknown[]) => {
        const method = client[name];
        if (typeof method !== "function") {
            throw new Error(`Test client method ${name} is not available.`);
        }
        return Reflect.apply(method, client, args) as unknown;
    };
    return {
        close: () =>
            typeof client.close === "function"
                ? invoke("close", [])
                : undefined,
        reconnect: async () =>
            typeof client.reconnect === "function"
                ? await invoke("reconnect", [])
                : undefined,
        server: {
            async hello() {
                if (typeof client.hello === "function") {
                    return await invoke("hello", []);
                }
                return {
                    capabilities: ["request", "stream", "streamResume"],
                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                };
            },
        },
        artifact: {
            cancelTransfer: (...args: unknown[]) =>
                invoke("cancelTransfer", args),
            createShare: (...args: unknown[]) => invoke("createShare", args),
            getTransfer: (...args: unknown[]) => invoke("getTransfer", args),
            listShares: (...args: unknown[]) => invoke("listShares", args),
            listTransfers: (...args: unknown[]) =>
                invoke("listTransfers", args),
            revokeShare: (...args: unknown[]) => invoke("revokeShare", args),
            startTransfer: (...args: unknown[]) =>
                invoke("startTransfer", args),
        },
        approval: (instance: string) => ({
            decide: (...args: unknown[]) => invoke("decideToolApproval", [instance, ...args]),
            get: (...args: unknown[]) => invoke("getToolApproval", [instance, ...args]),
            list: (...args: unknown[]) => invoke("listToolApprovals", [instance, ...args]),
        }),
        cli: {
            command: (...args: unknown[]) => invoke("cliCommand", args),
            commands: (...args: unknown[]) =>
                typeof client.cliCommands === "function"
                    ? invoke("cliCommands", args)
                    : [],
        },
        config: {
            get: (...args: unknown[]) => invoke("getConfig", args),
            getMessagePreferences: (...args: unknown[]) =>
                invoke("getMessagePreferences", args),
            update: (...args: unknown[]) => invoke("updateConfig", args),
            updateMessagePreferences: (...args: unknown[]) =>
                invoke("updateMessagePreferences", args),
            validate: (...args: unknown[]) => invoke("validateConfig", args),
        },
        context: {
            disable: (...args: unknown[]) => invoke("contextDisable", args),
            list: (...args: unknown[]) => invoke("contextList", args),
            renew: (...args: unknown[]) => invoke("contextRenew", args),
        },
        contextMessage: {
            listContextMessages: (...args: unknown[]) =>
                invoke("listContextMessages", args),
            listMessageEntries: (...args: unknown[]) =>
                invoke("listMessageEntries", args),
            queueContextMessage: (...args: unknown[]) =>
                invoke("createContextMessage", args),
        },
        extension: {
            disable: (...args: unknown[]) => invoke("extensionDisable", args),
            enable: (...args: unknown[]) => invoke("extensionEnable", args),
            get: (...args: unknown[]) => invoke("extensionGet", args),
            install: (...args: unknown[]) => invoke("extensionInstall", args),
            list: (...args: unknown[]) => invoke("extensionList", args),
            reload: (...args: unknown[]) => invoke("extensionReload", args),
            remove: (...args: unknown[]) => invoke("extensionRemove", args),
        },
        instance: {
            createInstance: (...args: unknown[]) => invoke("createInstance", args),
            createInstanceSchema: (...args: unknown[]) =>
                invoke("getInstanceCreateSchema", args),
            deleteInstance: (...args: unknown[]) => invoke("deleteInstance", args),
            disableInstance: (...args: unknown[]) => invoke("disableInstance", args),
            enableInstance: (...args: unknown[]) => invoke("enableInstance", args),
            listInstances: (...args: unknown[]) => invoke("listInstances", args),
            validateInstanceCreate: (...args: unknown[]) =>
                invoke("validateInstanceCreateDraft", args),
        },
        mcp: {
            decideApproval: (...args: unknown[]) =>
                invoke("decideMcpApproval", args),
            listApprovals: (...args: unknown[]) =>
                invoke("listMcpApprovals", args),
            status: (...args: unknown[]) => invoke("mcpStatus", args),
        },
        overview: {
            get: (...args: unknown[]) => invoke("overview", args),
        },
        reverse: {
            createCode: (...args: unknown[]) =>
                invoke("createReverseDeviceCode", args),
            revokeToken: (...args: unknown[]) =>
                invoke("revokeReverseDeviceToken", args),
            rotateToken: (...args: unknown[]) =>
                invoke("rotateReverseDeviceToken", args),
        },
        runtime: (instance: string) => ({
            refresh: (...args: unknown[]) => invoke("refreshStatus", [instance, ...args]),
            snapshot: (...args: unknown[]) => invoke("getSnapshot", [instance, ...args]),
            start: (...args: unknown[]) => invoke("startInstance", [instance, ...args]),
            stop: (...args: unknown[]) => invoke("stopInstance", [instance, ...args]),
            readLogs: (...args: unknown[]) => invoke("readLogs", [instance, ...args]),
            subscribe: (...args: unknown[]) => invoke("subscribe", [instance, ...args]),
        }),
        web: {
            applications: (...args: unknown[]) =>
                invoke("webApplications", args),
        },
        tool: (instance: string) => ({
            call: (...args: unknown[]) => invoke("callTool", [instance, ...args]),
            listCalls: (...args: unknown[]) => invoke("listToolCalls", [instance, ...args]),
        }),
    } as never;
}
