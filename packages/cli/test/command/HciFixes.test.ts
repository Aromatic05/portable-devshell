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
import { createBuffer } from "../support/CliTestSupport.js";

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
    assert.match(usage, /instance env \(except list\)/u);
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

test("approval, tool calls, config, and oauth render human-readable text while preserving --output json", async () => {
    const sampleApproval = {
        approvalId: "appr-1",
        callId: "call-1",
        createdAt: "2026-12-25T00:00:00Z",
        expiresAt: "2026-12-25T00:05:00Z",
        inputSummary: '{"command":"rm -rf tmp"}',
        instance: "box-a",
        reason: "high risk",
        riskLevel: "high",
        source: "mcp",
        status: "pending",
        toolName: "bash_run",
        workspace: "/repo",
    };
    const sampleCall = {
        callId: "call-1",
        startedAt: "2026-12-25T00:00:00Z",
        status: "completed",
        toolName: "file_read",
        workspace: "/repo",
    };
    const sampleConfig = {
        control: { artifactDirectTransfer: false, logLevel: "info" },
        instances: [{ enabled: true, mcp: { enabled: true }, name: "box-a", provider: "local" }],
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17890,
            oauth2: { approval: "token" },
            publicBaseUrl: "https://devshell.example",
        },
        restartControlRequired: true,
        web: {
            auth: "none",
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17891,
            publicBaseUrl: "http://127.0.0.1:17891",
        },
    };
    const sampleOAuth = {
        approvalId: "oa-1",
        clientId: "cid-1",
        clientName: "Gemini Web",
        createdAt: "2026-12-25T00:00:00Z",
        expiresAt: "2026-12-25T00:05:00Z",
        kind: "authorization",
        redirectUris: [],
        requestedResources: [],
        requestedScopes: ["mcp"],
        status: "pending",
    };
    const { cli, stdout, stderr } = createTestCli({
        approval: (inst: string) => ({
            decide: async () => ({ ...sampleApproval, instance: inst, status: "approved" }),
            get: async () => ({ ...sampleApproval, instance: inst }),
            list: async () => (inst === "box-a" ? [sampleApproval] : []),
        }),
        cli: { commands: async () => [] },
        config: {
            get: async () => sampleConfig,
            update: async () => sampleConfig,
            validate: async () => sampleConfig,
        },
        instance: {
            list: async () => [{ name: "box-a" }, { name: "box-b" }],
        },
        mcp: {
            decideApproval: async () => ({ ...sampleOAuth, status: "approved" }),
            listApprovals: async () => [sampleOAuth],
            status: async () => ({ authMode: "oauth2", oauthReady: true, running: true }),
        },
        tool: () => ({
            listCalls: async () => [sampleCall],
        }),
    });

    // Aggregated approval list without <instance>
    assert.equal(await cli.run(["approval", "list"]), 0);
    assert.match(stdout.flush(), /appr-1\tbox-a\tpending\thigh\tbash_run/u);

    assert.equal(await cli.run(["--output", "json", "approval", "list"]), 0);
    assert.deepEqual(JSON.parse(stdout.flush()), [sampleApproval]);

    assert.equal(await cli.run(["@box-a", "approval", "show", "appr-1"]), 0);
    assert.match(stdout.flush(), /approvalId: appr-1[\s\S]*tool: bash_run[\s\S]*risk: high/u);

    assert.equal(await cli.run(["@box-a", "tool", "calls"]), 0);
    assert.match(stdout.flush(), /call-1\tfile_read\tcompleted/u);

    assert.equal(await cli.run(["config", "get"]), 0);
    assert.match(stdout.flush(), /mcp: enabled[\s\S]*restartControlRequired: true/u);

    assert.equal(await cli.run(["--output", "json", "config", "get"]), 0);
    assert.deepEqual(JSON.parse(stdout.flush()), sampleConfig);

    assert.equal(await cli.run(["oauth", "status"]), 0);
    assert.match(stdout.flush(), /running: true\noauthReady: true\nauthMode: oauth2\n/u);

    assert.equal(await cli.run(["oauth", "list"]), 0);
    assert.match(stdout.flush(), /oa-1\tpending\tauthorization\tGemini Web/u);

    assert.equal(await cli.run(["oauth", "approve", "oa-1"]), 0);
    assert.match(stdout.flush(), /approvalId: oa-1\nstatus: approved/u);

    assert.equal(stderr.flush(), "");

    // Aggregated approval list warns on partial failure while keeping stdout JSON valid, and fails when all instances fail
    const partial = createTestCli({
        approval: (inst: string) => ({
            list: async () => {
                if (inst === "box-b") throw new Error("box-b offline");
                return [sampleApproval];
            },
        }),
        cli: { commands: async () => [] },
        instance: { list: async () => [{ name: "box-a" }, { name: "box-b" }] },
    });
    assert.equal(await partial.cli.run(["--output", "json", "approval", "list"]), 0);
    assert.deepEqual(JSON.parse(partial.stdout.flush()), [sampleApproval]);
    assert.match(partial.stderr.flush(), /warning: failed to list approvals for box-b/u);

    const allFail = createTestCli({
        approval: () => ({
            list: async () => {
                throw new Error("all instances unreachable");
            },
        }),
        cli: { commands: async () => [] },
        instance: { list: async () => [{ name: "box-a" }] },
    });
    assert.notEqual(await allFail.cli.run(["approval", "list"]), 0);
    assert.match(allFail.stderr.flush(), /all instances unreachable/u);
});
