import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    PROCESS_PORT,
    type ProcessTransport,
} from "@portable-devshell/shared";

import { CliMain } from "../../src/app/Main.js";
import { CliParser } from "../../src/command/Parse.js";
import { renderCliUsage } from "../../src/command/Usage.js";
import { createCliRuntimeAdapter } from "../../src/transport/Runtime.js";

function createBuffer() {
    let text = "";
    return {
        flush(): string {
            const current = text;
            text = "";
            return current;
        },
        write(chunk: string): void {
            text += chunk;
        },
    };
}

test("CliParser supports help <topic>, mobile --help, config network, and --as with auth explain", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["help"]), { kind: "help" });
    assert.deepEqual(parser.parse(["help", "config"]), { kind: "help", topic: "config" });
    assert.deepEqual(parser.parse(["help", "config", "update"]), {
        command: "update",
        kind: "help",
        topic: "config",
    });
    assert.deepEqual(parser.parse(["help", "code"]), { kind: "help", topic: "code" });
    assert.deepEqual(parser.parse(["help", "instance"]), { kind: "instance.help" });
    assert.deepEqual(parser.parse(["help", "mobile"]), { kind: "help" });
    assert.deepEqual(parser.parse(["mobile", "--help"]), { kind: "help" });

    assert.deepEqual(parser.parse(["--as", "ctx-1", "auth", "explain", "/instances", "list"]), {
        as: "ctx-1",
        kind: "auth.explain",
        method: "list",
        path: "/instances",
    });
    assert.throws(
        () =>
            parser.parse([
                "--as",
                "ctx-1",
                "auth",
                "explain",
                "/instances",
                "list",
                "--as",
                "ctx-2",
            ]),
        /--as may only be specified once/u,
    );

    assert.deepEqual(parser.parse(["config", "network", "set", "listenPort=19443"]), {
        input: {
            kind: "network",
            source: JSON.stringify({ listenPort: 19443 }),
        },
        kind: "config.update",
    });
    assert.deepEqual(parser.parse(["config", "network", "patch", '{"enabled":true}']), {
        input: {
            kind: "network",
            source: '{"enabled":true}',
        },
        kind: "config.update",
    });
});

test("renderCliUsage places --no-instances under start and documents Secret Vault and @<instance> scope", () => {
    const usage = renderCliUsage();
    const lines = usage.split("\n");
    const startIndex = lines.findIndex((line) => line.includes("start [--no-sandbox]"));
    const restartIndex = lines.findIndex((line) => line.includes("restart [--no-sandbox]"));
    const noInstancesIndex = lines.findIndex((line) => line.includes("--no-instances:"));
    assert.ok(startIndex >= 0 && restartIndex > startIndex);
    assert.ok(noInstancesIndex > startIndex && noInstancesIndex < restartIndex);
    assert.match(usage, /Secret Vault/u);
    assert.match(usage, /@<instance> applies to/u);
});

test("CliMain omits workingDirectory for remote Control targets on extension commands and code.eval", async () => {
    const cliOptions: Array<Record<string, unknown>> = [];
    const codeRequests: Array<Record<string, unknown>> = [];

    const runWithControlUrl = async (controlUrl: string) => {
        const cli = new CliMain({
            controlUrl,
            createCliClients: () =>
                ({
                    cli: {
                        async command(
                            _id: string,
                            _argv: readonly string[],
                            options: Record<string, unknown>,
                        ) {
                            cliOptions.push(options);
                            return { kind: "text", text: "ok" };
                        },
                        async commands() {
                            return [{ extensionId: "skill", id: "skill", title: "Skill" }];
                        },
                    },
                    close() {},
                    code: {
                        async eval(request: Record<string, unknown>) {
                            codeRequests.push(request);
                            return {
                                hasValue: true,
                                meta: { truncatedLogs: false, truncatedValue: false },
                                value: 42,
                            };
                        },
                    },
                    server: {
                        async hello() {
                            return {
                                capabilities: ["request"],
                                protocolVersion: CONTROL_PROTOCOL_VERSION,
                            };
                        },
                    },
                }) as never,
            stderr: createBuffer(),
            stdout: createBuffer(),
        });
        assert.equal(await cli.run(["skill", "list"]), 0);
        assert.equal(await cli.run(["code", "1 + 1"]), 0);
    };

    await runWithControlUrl("https://remote-control.example");
    assert.equal("workingDirectory" in cliOptions[0]!, false);
    assert.equal("workingDirectory" in codeRequests[0]!, false);

    await runWithControlUrl("");
    assert.equal(cliOptions[1]?.workingDirectory, process.cwd());
    assert.equal(codeRequests[1]?.workingDirectory, process.cwd());
});

test("CliMain preserves extension subcommand --help and supports help <extension> <subcommand>", async () => {
    const received: Array<{ args: readonly string[]; id: string }> = [];
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            ({
                cli: {
                    async command(id: string, args: readonly string[]) {
                        received.push({ args, id });
                        return { kind: "text", text: `help:${id}:${args.join(" ")}` };
                    },
                    async commands() {
                        return [{ extensionId: "skill", id: "skill", title: "Skill" }];
                    },
                },
                close() {},
                server: {
                    async hello() {
                        return {
                            capabilities: ["request"],
                            protocolVersion: CONTROL_PROTOCOL_VERSION,
                        };
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["skill", "push", "--help"]), 0);
    assert.equal(await cli.run(["skill", "--help"]), 0);
    assert.equal(await cli.run(["help", "skill", "push"]), 0);
    assert.deepEqual(received, [
        { args: ["push", "--help"], id: "skill" },
        { args: ["help"], id: "skill" },
        { args: ["help", "push"], id: "skill" },
    ]);
    assert.equal(stderr.flush(), "");
});

test("CliMain detects builtin typos when Control is stopped instead of reporting control.notRunning", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        createCliClients: () =>
            ({
                close() {},
                server: {
                    async hello() {
                        throw Object.assign(new Error("Control is not running"), {
                            code: "control.notRunning",
                        });
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    const code = await cli.run(["statuz"]);
    assert.equal(code, 2);
    assert.match(stderr.flush(), /Unknown command "statuz"\. Did you mean "status"\?/u);
});

test("instance env validate sets failure exit code when validation returns ok: false", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    let validateResult: { issues: Array<{ code: string; message: string }>; ok: boolean } = {
        issues: [{ code: "missing", message: "Target workspace missing" }],
        ok: false,
    };
    const cli = new CliMain({
        createCliClients: () =>
            ({
                cli: {
                    async commands() {
                        return [];
                    },
                },
                close() {},
                instance: {
                    async list() {
                        return [{ enabled: true, name: "local-pc" }];
                    },
                    async validateWorkspaceEnv() {
                        return validateResult;
                    },
                },
                server: {
                    async hello() {
                        return {
                            capabilities: ["request"],
                            protocolVersion: CONTROL_PROTOCOL_VERSION,
                        };
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.equal(await cli.run(["instance", "env", "validate", "--workspace", "/tmp/proj"]), 1);
    assert.match(stdout.flush(), /missing: Target workspace missing/u);

    validateResult = { issues: [], ok: true };
    assert.equal(await cli.run(["instance", "env", "validate", "--workspace", "/tmp/proj"]), 0);
    assert.match(stdout.flush(), /^ok:/u);
});

test("startInteractive cancels a hung post-open start stream when AbortSignal fires", async (t) => {
    const endpoint = new Endpoint({ host: "alpha" });
    t.after(() => endpoint.close());
    const connection = await endpoint.connect("alpha", PROCESS_PORT);
    endpoint.connect = async () => connection;
    const adapter = createCliRuntimeAdapter(endpoint, "alpha", {} as ProcessTransport);

    const controller = new AbortController();
    const pending = adapter.start(undefined, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 15));
    controller.abort(new Error("Instance start timed out after 30000ms."));

    await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: unknown }).code, "transport.aborted");
        assert.match(error.message, /timed out after 30000ms/u);
        return true;
    });
});
