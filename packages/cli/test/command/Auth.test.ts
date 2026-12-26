import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    type AuthExplainRequest,
    type AuthExplainResult,
    type CodeEvalRequest,
    type CodeEvalResult,
} from "@portable-devshell/shared";

import { CliMain } from "../../src/app/Main.js";
import { executeAuthCommand } from "../../src/command/auth/index.js";
import { dispatchCliCommand, type CliDispatchContext } from "../../src/command/Dispatch.js";
import { CliParser } from "../../src/command/Parse.js";

const makeDispatchCtx = (
    command: (
        id: string,
        argv: readonly string[],
        options?: Record<string, unknown>,
    ) => Promise<unknown>,
): CliDispatchContext =>
    ({
        clients: { cli: { command } },
        controlNegotiated: true,
        outputFormat: "text",
        stderr: { write() {} },
        stdin: Readable.from([]),
        stdout: { write() {} },
        writeValue() {},
    }) as unknown as CliDispatchContext;

test("CLI parses auth explain command with optional --as and --json flags", () => {
    const parser = new CliParser();
    const cases: Array<[string[], Record<string, unknown>]> = [
        [
            ["auth", "explain", "/instances/box-a/file", "read"],
            { kind: "auth.explain", method: "read", path: "/instances/box-a/file" },
        ],
        [
            ["auth", "explain", "/instances/box-a/secret", "set", "--as", "ctx-1", "--json"],
            {
                as: "ctx-1",
                json: true,
                kind: "auth.explain",
                method: "set",
                path: "/instances/box-a/secret",
            },
        ],
        [
            ["auth", "explain", "--as=instance:box-a", "/instances/box-b/file", "read"],
            {
                as: "instance:box-a",
                kind: "auth.explain",
                method: "read",
                path: "/instances/box-b/file",
            },
        ],
        [["auth", "--help"], { kind: "help", topic: "auth" }],
    ];
    for (const [argv, expected] of cases) assert.deepEqual(parser.parse(argv), expected);
    assert.throws(
        () => parser.parse(["auth", "explain", "/instances/box-a/file"]),
        /Usage: devshell auth explain/u,
    );
    assert.throws(
        () => parser.parse(["auth", "explain", "/instances/box-a/file", "read", "--as", ""]),
        /non-empty value for --as/u,
    );
});

test("CLI executes auth explain in text and --json modes", async () => {
    const calls: AuthExplainRequest[] = [];
    const textWrites: Array<{ text: string; value: unknown }> = [];
    const jsonWrites: unknown[] = [];
    const sampleResult: AuthExplainResult = {
        actor: { channel: "local-socket", kind: "owner", subjectId: "local-owner" },
        allowed: false,
        code: "object.notFound",
        effectiveSpace: {
            ctxId: "ctx-1",
            entryInstanceId: "11111111-1111-4111-8111-111111111111",
            entryInstanceName: "box-a",
            kind: "context",
        },
        layer: "visibility",
        method: "set",
        path: "/instances/box-a/secret",
        reason: 'Method "set" requires owner root authority.',
        targetUuid: "22222222-2222-4222-8222-222222222222",
        trace: ["space=context:ctx-1", "layer=visibility -> deny"],
    };
    const context = {
        clients: {
            mcp: {
                async explain(input: AuthExplainRequest) {
                    calls.push(input);
                    return sampleResult;
                },
            },
        },
        writeJson(value: unknown) {
            jsonWrites.push(value);
        },
        writeValue(value: unknown, text: string) {
            textWrites.push({ text, value });
        },
    } as unknown as CliDispatchContext;

    assert.equal(
        await executeAuthCommand(
            { as: "ctx-1", kind: "auth.explain", method: "set", path: "/instances/box-a/secret" },
            context,
        ),
        true,
    );
    assert.deepEqual(calls[0], { as: "ctx-1", method: "set", path: "/instances/box-a/secret" });
    assert.match(textWrites[0]!.text, /Decision: DENY/u);
    assert.match(textWrites[0]!.text, /Layer:\s+visibility/u);
    assert.match(textWrites[0]!.text, /Space:\s+context:ctx-1 \(entry=box-a\)/u);
    assert.match(
        textWrites[0]!.text,
        /Trace:\n {2}- space=context:ctx-1\n {2}- layer=visibility -> deny/u,
    );

    assert.equal(
        await executeAuthCommand(
            {
                as: "ctx-1",
                json: true,
                kind: "auth.explain",
                method: "set",
                path: "/instances/box-a/secret",
            },
            context,
        ),
        true,
    );
    assert.deepEqual(jsonWrites[0], sampleResult);
});

test("CLI parses global --as prefix for extension commands and code, rejects empty --as and unsupported commands", () => {
    const parser = new CliParser();
    const valid: Array<[string[], Record<string, unknown>]> = [
        [
            ["--as", "ctx-1", "skill", "list"],
            { args: ["list"], asSpace: "ctx-1", commandId: "skill", kind: "cli.command" },
        ],
        [
            ["--as=ctx-1", "@box-b", "skill", "list"],
            {
                args: ["list"],
                asSpace: "ctx-1",
                commandId: "skill",
                instance: "box-b",
                kind: "cli.command",
            },
        ],
        [
            ["@box-b", "--as", "instance:box-a", "skill", "list"],
            {
                args: ["list"],
                asSpace: "instance:box-a",
                commandId: "skill",
                instance: "box-b",
                kind: "cli.command",
            },
        ],
        [
            ["--as", "ctx-1", "code", "1+1"],
            {
                asSpace: "ctx-1",
                input: { kind: "inline-or-file", value: "1+1" },
                kind: "code.eval",
            },
        ],
    ];
    for (const [argv, expected] of valid) assert.deepEqual(parser.parse(argv), expected);

    const invalid: Array<[string[], RegExp]> = [
        [["--as"], /non-empty value for --as/u],
        [["--as", "", "skill", "list"], /non-empty value for --as/u],
        [["--as=", "skill", "list"], /non-empty value for --as/u],
        [["--as", "ctx-1"], /Usage: devshell --as/u],
        [["--as", "ctx-1", "--as", "ctx-2", "skill", "list"], /only be specified once/u],
        [["--as", "ctx-1", "status"], /Cannot use --as ctx-1/u],
        [["--as", "ctx-1", "migrate"], /Cannot use --as ctx-1/u],
    ];
    for (const [argv, pattern] of invalid) assert.throws(() => parser.parse(argv), pattern);
});

test("CLI Main and dispatch forward global --as to cli.command and code.eval RPCs", async () => {
    const cliCalls: Array<{
        argv: readonly string[];
        commandId: string;
        options: Record<string, unknown>;
    }> = [];
    const codeCalls: CodeEvalRequest[] = [];
    const stderrChunks: string[] = [];
    const makeMain = () =>
        new CliMain({
            createCliClients: () =>
                ({
                    cli: {
                        command: async (
                            commandId: string,
                            argv: readonly string[],
                            options: Record<string, unknown> = {},
                        ) => {
                            cliCalls.push({ argv, commandId, options });
                            return { kind: "text", text: "ok-skill" };
                        },
                        commands: async () => [
                            {
                                extensionId: "skill",
                                id: "skill",
                                instanceScoped: true,
                                title: "Skill",
                            },
                        ],
                    },
                    close() {},
                    code: {
                        describe: async () => ({ dts: "", namespaces: [] }),
                        eval: async (request: CodeEvalRequest): Promise<CodeEvalResult> => {
                            codeCalls.push(request);
                            return {
                                hasValue: true,
                                logs: [],
                                meta: {
                                    callId: "c-1",
                                    durationMs: 1,
                                    toolCalls: 0,
                                    truncatedLogs: false,
                                    truncatedValue: false,
                                },
                                value: 2,
                            };
                        },
                    },
                    server: { hello: async () => ({ protocolVersion: CONTROL_PROTOCOL_VERSION }) },
                }) as never,
            stderr: { write: (chunk) => void stderrChunks.push(chunk) },
            stdin: Readable.from([]),
            stdout: { write() {} },
        });

    assert.equal(await makeMain().run(["--as", "ctx-1", "skill", "list"]), 0);
    assert.deepEqual(cliCalls, [
        {
            argv: ["list"],
            commandId: "skill",
            options: { ...cliCalls[0]!.options, asSpace: "ctx-1" },
        },
    ]);

    assert.equal(await makeMain().run(["--as", "ctx-1", "code", "1+1"]), 0);
    assert.equal(codeCalls.length, 1);
    assert.equal(codeCalls[0]!.asSpace, "ctx-1");
    assert.equal(codeCalls[0]!.source, "1+1");

    assert.notEqual(await makeMain().run(["--as", "ctx-1", "status"]), 0);
    assert.match(stderrChunks.join(""), /Cannot use --as ctx-1/u);

    const directCalls: Array<Record<string, unknown>> = [];
    await dispatchCliCommand(
        { args: ["list"], asSpace: "ctx-2", commandId: "skill", kind: "cli.command" },
        makeDispatchCtx(async (_id, _argv, options = {}) => {
            directCalls.push(options);
            return { kind: "text", text: "ok" };
        }),
    );
    assert.equal(directCalls[0]?.asSpace, "ctx-2");

    const rejectCtx = makeDispatchCtx(async () => {
        throw new Error("must not dispatch");
    });
    for (const args of [
        ["--instance", "box-a", "runtime", "prepare"],
        ["-i", "box-a", "runtime", "prepare"],
        ["runtime", "prepare", "--instance", "box-a"],
    ]) {
        await assert.rejects(
            () =>
                dispatchCliCommand(
                    { args, asSpace: "ctx-1", commandId: "browser", kind: "cli.command" },
                    rejectCtx,
                ),
            /Cannot use --as with local browser runtime preparation/u,
        );
    }
});
