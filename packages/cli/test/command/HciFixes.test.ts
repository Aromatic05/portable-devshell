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
        flush: () => {
            const current = text;
            text = "";
            return current;
        },
        write: (chunk: string) => {
            text += chunk;
        },
    };
}

const okHello = async () => ({
    capabilities: ["request"],
    protocolVersion: CONTROL_PROTOCOL_VERSION,
});

function createTestCli(clients: Record<string, unknown>, controlUrl?: string) {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        ...(controlUrl !== undefined ? { controlUrl } : {}),
        createCliClients: () => ({ close() {}, server: { hello: okHello }, ...clients }) as never,
        stderr,
        stdout,
    });
    return { cli, stderr, stdout };
}

test("CliParser supports help <topic>, mobile --help, config network, and --as with auth explain", () => {
    const parser = new CliParser();
    const cases: Array<[string[], unknown]> = [
        [["help"], { kind: "help" }],
        [["help", "config"], { kind: "help", topic: "config" }],
        [["help", "config", "update"], { command: "update", kind: "help", topic: "config" }],
        [["help", "code"], { kind: "help", topic: "code" }],
        [["help", "instance"], { kind: "instance.help" }],
        [["help", "mobile"], { kind: "help" }],
        [["mobile", "--help"], { kind: "help" }],
        [
            ["--as", "ctx-1", "auth", "explain", "/instances", "list"],
            { as: "ctx-1", kind: "auth.explain", method: "list", path: "/instances" },
        ],
        [
            ["config", "network", "set", "listenPort=19443"],
            {
                input: { kind: "network", source: JSON.stringify({ listenPort: 19443 }) },
                kind: "config.update",
            },
        ],
        [
            ["config", "network", "patch", '{"enabled":true}'],
            { input: { kind: "network", source: '{"enabled":true}' }, kind: "config.update" },
        ],
    ];
    for (const [argv, expected] of cases) assert.deepEqual(parser.parse(argv), expected);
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
});

test("renderCliUsage places --no-instances under start and documents Secret Vault and @<instance> scope", () => {
    const usage = renderCliUsage();
    const lines = usage.split("\n");
    const startIdx = lines.findIndex((l) => l.includes("start [--no-sandbox]"));
    const restartIdx = lines.findIndex((l) => l.includes("restart [--no-sandbox]"));
    const noInstIdx = lines.findIndex((l) => l.includes("--no-instances:"));
    assert.ok(
        startIdx >= 0 && restartIdx > startIdx && noInstIdx > startIdx && noInstIdx < restartIdx,
    );
    assert.match(usage, /Secret Vault/u);
    assert.match(usage, /@<instance> applies to/u);
});

test("CliMain omits workingDirectory for remote Control targets on extension commands and code.eval", async () => {
    const cliOptions: Array<Record<string, unknown>> = [];
    const codeRequests: Array<Record<string, unknown>> = [];
    const runWithControlUrl = async (controlUrl: string) => {
        const { cli } = createTestCli(
            {
                cli: {
                    command: async (
                        _id: string,
                        _argv: readonly string[],
                        opts: Record<string, unknown>,
                    ) => {
                        cliOptions.push(opts);
                        return { kind: "text", text: "ok" };
                    },
                    commands: async () => [{ extensionId: "skill", id: "skill", title: "Skill" }],
                },
                code: {
                    eval: async (req: Record<string, unknown>) => {
                        codeRequests.push(req);
                        return {
                            hasValue: true,
                            meta: { truncatedLogs: false, truncatedValue: false },
                            value: 42,
                        };
                    },
                },
            },
            controlUrl,
        );
        assert.equal(await cli.run(["skill", "list"]), 0);
        assert.equal(await cli.run(["code", "1 + 1"]), 0);
    };

    await runWithControlUrl("https://remote-control.example");
    assert.deepEqual(
        ["workingDirectory" in cliOptions[0]!, "workingDirectory" in codeRequests[0]!],
        [false, false],
    );
    await runWithControlUrl("");
    assert.deepEqual(
        [cliOptions[1]?.workingDirectory, codeRequests[1]?.workingDirectory],
        [process.cwd(), process.cwd()],
    );
});

test("CliMain preserves extension subcommand --help and supports help <extension> <subcommand>", async () => {
    const received: Array<{ args: readonly string[]; id: string }> = [];
    const { cli, stderr } = createTestCli({
        cli: {
            command: async (id: string, args: readonly string[]) => {
                received.push({ args, id });
                return { kind: "text", text: `help:${id}:${args.join(" ")}` };
            },
            commands: async () => [{ extensionId: "skill", id: "skill", title: "Skill" }],
        },
    });
    for (const argv of [
        ["skill", "push", "--help"],
        ["skill", "--help"],
        ["help", "skill", "push"],
    ]) {
        assert.equal(await cli.run(argv), 0);
    }
    assert.deepEqual(received, [
        { args: ["push", "--help"], id: "skill" },
        { args: ["help"], id: "skill" },
        { args: ["help", "push"], id: "skill" },
    ]);
    assert.equal(stderr.flush(), "");
});

test("CliMain detects builtin typos when Control is stopped instead of reporting control.notRunning", async () => {
    const { cli, stderr } = createTestCli({
        server: {
            hello: async () => {
                throw Object.assign(new Error("Control is not running"), {
                    code: "control.notRunning",
                });
            },
        },
    });
    assert.equal(await cli.run(["statuz"]), 2);
    assert.match(stderr.flush(), /Unknown command "statuz"\. Did you mean "status"\?/u);
});

test("instance env validate sets failure exit code when validation returns ok: false", async () => {
    let validateResult: { issues: Array<{ code: string; message: string }>; ok: boolean } = {
        issues: [{ code: "missing", message: "Target workspace missing" }],
        ok: false,
    };
    const { cli, stdout } = createTestCli({
        cli: { commands: async () => [] },
        instance: {
            list: async () => [{ enabled: true, name: "local-pc" }],
            validateWorkspaceEnv: async () => validateResult,
        },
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
