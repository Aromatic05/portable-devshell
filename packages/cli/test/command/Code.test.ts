import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    type CodeDescribeRequest,
    type CodeDescribeResult,
    type CodeEvalRequest,
    type CodeEvalResult,
    type CodeEvalStreamOptions,
    type CodeTransport,
} from "@portable-devshell/shared";

import { CliRenderError } from "../../src/app/Failure.js";
import { CliMain } from "../../src/app/Main.js";
import { executeCodeCommand } from "../../src/command/code/Command.js";
import {
    commandUsesControlClient,
    type CliDispatchContext,
    type CliOutputFormat,
} from "../../src/command/Dispatch.js";
import { CliParser } from "../../src/command/Parse.js";
import {
    renderCliTopicUsage,
    renderCliUsage,
} from "../../src/command/Usage.js";

function createBuffer(): {
    flush: () => string;
    peek: () => string;
    write: (chunk: string) => void;
} {
    const chunks: string[] = [];
    return {
        flush() {
            const value = chunks.join("");
            chunks.length = 0;
            return value;
        },
        peek() {
            return chunks.join("");
        },
        write(chunk: string) {
            chunks.push(chunk);
        },
    };
}

function makeContext(options: {
    code: CodeTransport;
    outputFormat?: CliOutputFormat;
    stdin?: NodeJS.ReadableStream;
}) {
    const stdout = createBuffer();
    const stderr = createBuffer();
    const outputFormat = options.outputFormat ?? "text";
    const context = {
        clients: {
            code: options.code,
        },
        controlNegotiated: true,
        outputFormat,
        stderr,
        stdin: options.stdin ?? Readable.from([]),
        stdout,
        writeJson: (value: unknown) => {
            stdout.write(
                `${JSON.stringify(value, null, outputFormat === "jsonl" ? undefined : 2)}\n`,
            );
        },
        writeRecords: (values: readonly unknown[], text: string) => {
            if (outputFormat === "text") stdout.write(text);
            else if (outputFormat === "json")
                stdout.write(`${JSON.stringify(values, null, 2)}\n`);
            else
                for (const entry of values)
                    stdout.write(`${JSON.stringify(entry)}\n`);
        },
        writeValue: (value: unknown, text: string) => {
            if (outputFormat === "text") stdout.write(text);
            else
                stdout.write(
                    `${JSON.stringify(value, null, outputFormat === "jsonl" ? undefined : 2)}\n`,
                );
        },
    } as unknown as CliDispatchContext;
    return { context, stderr, stdout };
}

function makeEvalResult(
    overrides: Partial<CodeEvalResult> = {},
): CodeEvalResult {
    return {
        hasValue: false,
        logs: [],
        meta: {
            callId: "code-1",
            durationMs: 12,
            toolCalls: 0,
            truncatedLogs: false,
            truncatedValue: false,
        },
        ...overrides,
    };
}

test("CliParser parses code eval, options before/after positional, --, -f, -, --dts, and help", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["code"]), { kind: "help", topic: "code" });
    assert.deepEqual(parser.parse(["code", "help"]), {
        kind: "help",
        topic: "code",
    });
    assert.deepEqual(parser.parse(["code", "--help"]), {
        kind: "help",
        topic: "code",
    });
    assert.deepEqual(parser.parse(["code", "-h"]), {
        kind: "help",
        topic: "code",
    });
    assert.deepEqual(parser.parse(["code", "--dts", "--help"]), {
        kind: "help",
        topic: "code",
    });

    assert.deepEqual(parser.parse(["code", "1 + 1"]), {
        input: { kind: "inline-or-file", value: "1 + 1" },
        kind: "code.eval",
    });

    assert.deepEqual(
        parser.parse([
            "code",
            "-i",
            "alpha",
            "-w",
            "/repo",
            "--timeout",
            "5000",
            "await devshell.fs.list()",
        ]),
        {
            input: { kind: "inline-or-file", value: "await devshell.fs.list()" },
            instance: "alpha",
            kind: "code.eval",
            timeoutMs: 5000,
            workspace: "/repo",
        },
    );

    assert.deepEqual(
        parser.parse([
            "code",
            "1 + 2",
            "--instance=beta",
            "--workspace=/ws",
            "--timeout=1500",
        ]),
        {
            input: { kind: "inline-or-file", value: "1 + 2" },
            instance: "beta",
            kind: "code.eval",
            timeoutMs: 1500,
            workspace: "/ws",
        },
    );

    assert.deepEqual(
        parser.parse(["code", "-i", "alpha", "--", "-1 + 2"]),
        {
            input: { kind: "inline-or-file", value: "-1 + 2" },
            instance: "alpha",
            kind: "code.eval",
        },
    );

    assert.deepEqual(parser.parse(["code", "--", "-h"]), {
        input: { kind: "inline-or-file", value: "-h" },
        kind: "code.eval",
    });

    assert.deepEqual(parser.parse(["code", "-f", "./script.js", "-i", "dev"]), {
        input: { kind: "file", path: "./script.js" },
        instance: "dev",
        kind: "code.eval",
    });

    assert.deepEqual(parser.parse(["code", "--file=./script.mjs"]), {
        input: { kind: "file", path: "./script.mjs" },
        kind: "code.eval",
    });

    assert.deepEqual(parser.parse(["code", "-", "-w", "/repo"]), {
        input: { kind: "stdin" },
        kind: "code.eval",
        workspace: "/repo",
    });

    assert.deepEqual(parser.parse(["code", "-f", "-"]), {
        input: { kind: "stdin" },
        kind: "code.eval",
    });

    assert.deepEqual(parser.parse(["code", "--dts"]), {
        kind: "code.describe",
    });

    assert.deepEqual(
        parser.parse([
            "code",
            "--dts",
            "fs",
            "--filter",
            "read",
            "-i",
            "alpha",
        ]),
        {
            filter: "read",
            instance: "alpha",
            kind: "code.describe",
            target: "fs",
        },
    );

    assert.deepEqual(
        parser.parse([
            "code",
            "--filter=list",
            "--instance=alpha",
            "--dts",
            "instance",
        ]),
        {
            filter: "list",
            instance: "alpha",
            kind: "code.describe",
            target: "instance",
        },
    );
});

test("CliParser rejects invalid code flags and argument combinations", () => {
    const parser = new CliParser();

    assert.throws(
        () => parser.parse(["code", "--unknown", "1 + 1"]),
        (error: unknown) =>
            error instanceof CliRenderError &&
            error.code === "cli.usage" &&
            /Unknown option for code: --unknown/u.test(error.message),
    );
    assert.throws(
        () => parser.parse(["code", "-i"]),
        /requires a value/u,
    );
    assert.throws(
        () => parser.parse(["code", "--timeout", "0", "1"]),
        /positive integer/u,
    );
    assert.throws(
        () => parser.parse(["code", "--timeout", "abc", "1"]),
        /positive integer/u,
    );
    assert.throws(
        () => parser.parse(["code", "--filter", "fs", "1 + 1"]),
        /--filter is only supported with --dts/u,
    );
    assert.throws(
        () => parser.parse(["code", "--dts", "-f", "a.js"]),
        /--dts cannot be combined/u,
    );
    assert.throws(
        () => parser.parse(["code", "--dts", "-w", "/repo"]),
        /--dts cannot be combined/u,
    );
    assert.throws(
        () => parser.parse(["code", "--dts", "--timeout", "1000"]),
        /--dts cannot be combined/u,
    );
    assert.throws(
        () => parser.parse(["code", "--dts", "fs", "extra"]),
        /Usage: devshell code --dts/u,
    );
    assert.throws(
        () => parser.parse(["code", "-f", "a.js", "1 + 1"]),
        /Cannot specify both --file and a positional/u,
    );
    assert.throws(
        () => parser.parse(["code", "-f", "a.js", "-f", "b.js"]),
        /--file may only be specified once/u,
    );
    assert.throws(
        () => parser.parse(["code", "1 + 1", "2 + 2"]),
        /Unexpected argument for code/u,
    );
    assert.throws(
        () => parser.parse(["code", "-i", "alpha"]),
        /code requires/u,
    );
});

test("commandUsesControlClient and usage output cover code commands", () => {
    assert.equal(
        commandUsesControlClient({
            input: { kind: "inline-or-file", value: "1" },
            kind: "code.eval",
        }),
        true,
    );
    assert.equal(commandUsesControlClient({ kind: "code.describe" }), true);
    assert.equal(
        commandUsesControlClient({ kind: "help", topic: "code" }),
        false,
    );

    const rootUsage = renderCliUsage();
    assert.match(rootUsage, /\bcode\b/u);

    const topicUsage = renderCliTopicUsage("code");
    assert.match(topicUsage, /devshell code \[options\] <source-or-file>/u);
    assert.match(topicUsage, /--dts/u);
    assert.match(topicUsage, /--timeout/u);
});

test("executeCodeCommand streams text logs live to stdout/stderr and formats return values", async () => {
    const seenRequests: CodeEvalRequest[] = [];
    const transport: CodeTransport = {
        describe: async () => {
            throw new Error("describe not expected");
        },
        eval: async (request, options) => {
            seenRequests.push(request);
            options?.onLog?.({ level: "log", text: "hello log", timestampMs: 1 });
            options?.onLog?.({ level: "info", text: "hello info", timestampMs: 2 });
            options?.onLog?.({ level: "warn", text: "careful warn", timestampMs: 3 });
            options?.onLog?.({ level: "error", text: "boom err", timestampMs: 4 });
            return makeEvalResult({
                hasValue: true,
                logs: [
                    { level: "log", text: "hello log", timestampMs: 1 },
                    { level: "info", text: "hello info", timestampMs: 2 },
                    { level: "warn", text: "careful warn", timestampMs: 3 },
                    { level: "error", text: "boom err", timestampMs: 4 },
                ],
                value: { ok: true, count: 2 },
            });
        },
    };

    const { context, stderr, stdout } = makeContext({
        code: transport,
        outputFormat: "text",
    });

    const handled = await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "({ ok: true, count: 2 })" },
            instance: "alpha",
            kind: "code.eval",
            timeoutMs: 3000,
            workspace: "/repo",
        },
        context,
    );

    assert.equal(handled, true);
    assert.deepEqual(seenRequests, [
        {
            instance: "alpha",
            source: "({ ok: true, count: 2 })",
            timeoutMs: 3000,
            workingDirectory: process.cwd(),
            workspace: "/repo",
        },
    ]);
    assert.equal(
        stdout.flush(),
        'hello log\nhello info\n{\n  "ok": true,\n  "count": 2\n}\n',
    );
    assert.equal(stderr.flush(), "careful warn\nboom err\n");

    // String values print verbatim with trailing newline; no value prints nothing extra.
    transport.eval = async () =>
        makeEvalResult({ hasValue: true, value: "plain text result" });
    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "'plain text result'" },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(stdout.flush(), "plain text result\n");

    transport.eval = async () => makeEvalResult({ hasValue: false });
    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "undefined" },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(stdout.flush(), "");
});

test("executeCodeCommand supports json and jsonl output formats", async () => {
    const expectedResult = makeEvalResult({
        hasValue: true,
        logs: [{ level: "log", text: "step 1", timestampMs: 10 }],
        value: [1, 2, 3],
    });
    let stdoutDuringOnLog = "";

    const jsonHarness = makeContext({
        code: {
            describe: async () => {
                throw new Error("unexpected");
            },
            eval: async (_request, options) => {
                options?.onLog?.({ level: "log", text: "step 1", timestampMs: 10 });
                stdoutDuringOnLog = jsonHarness.stdout.peek();
                return expectedResult;
            },
        },
        outputFormat: "json",
    });

    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "[1, 2, 3]" },
            kind: "code.eval",
        },
        jsonHarness.context,
    );
    assert.equal(stdoutDuringOnLog, "");
    assert.equal(jsonHarness.stderr.flush(), "");
    assert.deepEqual(JSON.parse(jsonHarness.stdout.flush()), expectedResult);

    const jsonlHarness = makeContext({
        code: {
            describe: async () => {
                throw new Error("unexpected");
            },
            eval: async (_request, options) => {
                options?.onLog?.({ level: "log", text: "line 1", timestampMs: 10 });
                options?.onLog?.({ level: "warn", text: "line 2", timestampMs: 20 });
                return expectedResult;
            },
        },
        outputFormat: "jsonl",
    });

    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "[1, 2, 3]" },
            kind: "code.eval",
        },
        jsonlHarness.context,
    );
    const lines = jsonlHarness.stdout
        .flush()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[0], {
        level: "log",
        text: "line 1",
        timestampMs: 10,
        type: "log",
    });
    assert.deepEqual(lines[1], {
        level: "warn",
        text: "line 2",
        timestampMs: 20,
        type: "log",
    });
    assert.deepEqual(lines[2], {
        ...expectedResult,
        type: "result",
    });
    assert.equal(jsonlHarness.stderr.flush(), "");
});

test("executeCodeCommand executes -f files, positional .js/.mjs/.cjs files, inline fallback, and stdin", async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), "devshell-code-test-"));
    t.after(async () => {
        await rm(tempDir, { force: true, recursive: true });
    });

    const jsFile = join(tempDir, "probe.mjs");
    await writeFile(jsFile, "const x = 41;\nx + 1;\n", "utf8");
    const explicitFile = join(tempDir, "script.txt");
    await writeFile(explicitFile, "return 'from-file';\n", "utf8");

    const requests: CodeEvalRequest[] = [];
    const transport: CodeTransport = {
        describe: async () => {
            throw new Error("unexpected");
        },
        eval: async (request) => {
            requests.push(request);
            return makeEvalResult({ hasValue: true, value: 42 });
        },
    };

    const { context } = makeContext({
        code: transport,
        stdin: Readable.from(["const a = 2;\n", "a * 3\n"]),
    });

    // Positional .mjs file exists -> reads file and passes resolved filename
    const relJsPath = relative(process.cwd(), jsFile);
    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: relJsPath },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(requests[0]?.filename, resolve(process.cwd(), relJsPath));
    assert.equal(requests[0]?.source, "const x = 41;\nx + 1;\n");

    // Positional .js string that does NOT exist on disk -> treated as inline JS
    await executeCodeCommand(
        {
            input: { kind: "inline-or-file", value: "nonexistent.js" },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(requests[1]?.filename, undefined);
    assert.equal(requests[1]?.source, "nonexistent.js");

    // Explicit -f file (even non-.js extension) -> reads file and passes filename
    await executeCodeCommand(
        {
            input: { kind: "file", path: explicitFile },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(requests[2]?.filename, explicitFile);
    assert.equal(requests[2]?.source, "return 'from-file';\n");

    // Explicit -f missing file -> usage error
    await assert.rejects(
        executeCodeCommand(
            {
                input: { kind: "file", path: join(tempDir, "missing.js") },
                kind: "code.eval",
            },
            context,
        ),
        (error: unknown) =>
            error instanceof CliRenderError &&
            error.code === "cli.usage" &&
            /Could not read code file/u.test(error.message),
    );

    // Stdin execution
    await executeCodeCommand(
        {
            input: { kind: "stdin" },
            kind: "code.eval",
        },
        context,
    );
    assert.equal(requests[3]?.filename, undefined);
    assert.equal(requests[3]?.source, "const a = 2;\na * 3\n");
});

test("code stdin preserves UTF-8 characters split across pipe chunks", async () => {
    const source = 'return "中文😀"';
    const bytes = Buffer.from(source);
    const { context } = makeContext({
        stdin: Readable.from([bytes.subarray(0, 9), bytes.subarray(9, 16), bytes.subarray(16)]),
        code: {
            describe: async () => { throw new Error("unexpected describe"); },
            eval: async (request) => {
                assert.equal(request.source, source);
                return makeEvalResult();
            },
        },
    });
    await executeCodeCommand({ input: { kind: "stdin" }, kind: "code.eval" }, context);
});

test("executeCodeCommand executes --dts in text and json modes", async () => {
    const describeRequests: CodeDescribeRequest[] = [];
    const describeResult: CodeDescribeResult = {
        dts: "declare namespace devshell.fs {\n  function list(): Promise<string[]>;\n}",
        namespaces: ["fs"],
    };
    const transport: CodeTransport = {
        describe: async (request = {}) => {
            describeRequests.push(request);
            return describeResult;
        },
        eval: async () => {
            throw new Error("unexpected");
        },
    };

    const textHarness = makeContext({ code: transport, outputFormat: "text" });
    await executeCodeCommand(
        {
            filter: "list",
            instance: "alpha",
            kind: "code.describe",
            target: "fs",
        },
        textHarness.context,
    );
    assert.deepEqual(describeRequests, [
        { filter: "list", instance: "alpha", target: "fs" },
    ]);
    assert.equal(textHarness.stdout.flush(), `${describeResult.dts}\n`);

    const jsonHarness = makeContext({ code: transport, outputFormat: "json" });
    await executeCodeCommand({ kind: "code.describe" }, jsonHarness.context);
    assert.deepEqual(JSON.parse(jsonHarness.stdout.flush()), describeResult);
});

test("executeCodeCommand wires SIGINT to AbortController and cleans up listener", async () => {
    const beforeListeners = process.listenerCount("SIGINT");
    let capturedSignal: AbortSignal | undefined;

    const transport: CodeTransport = {
        describe: async () => {
            throw new Error("unexpected");
        },
        eval: async (_request, options?: CodeEvalStreamOptions) => {
            capturedSignal = options?.signal;
            return await new Promise<CodeEvalResult>((_resolve, reject) => {
                options?.signal?.addEventListener("abort", () => {
                    reject(options.signal?.reason ?? new Error("aborted"));
                });
                process.emit("SIGINT");
            });
        },
    };

    const { context } = makeContext({ code: transport });
    await assert.rejects(
        executeCodeCommand(
            {
                input: { kind: "inline-or-file", value: "while (true) {}" },
                kind: "code.eval",
            },
            context,
        ),
        /SIGINT/u,
    );

    assert.equal(capturedSignal?.aborted, true);
    assert.equal(process.listenerCount("SIGINT"), beforeListeners);
});

test("CliMain handles devshell code --help locally and routes code commands through Control", async () => {
    const stdout = createBuffer();
    const stderr = createBuffer();
    let helloCalls = 0;

    const helpCli = new CliMain({
        createCliClients: () =>
            ({
                close() {},
                server: {
                    async hello() {
                        helloCalls += 1;
                        throw new Error("help must not contact Control");
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.equal(await helpCli.run(["code", "--help"]), 0);
    assert.equal(helloCalls, 0);
    assert.match(stdout.flush(), /devshell code \[options\] <source-or-file>/u);
    assert.equal(stderr.flush(), "");

    const evalCalls: CodeEvalRequest[] = [];
    const evalCli = new CliMain({
        createCliClients: () =>
            ({
                cli: {
                    async commands() {
                        return [];
                    },
                },
                close() {},
                code: {
                    async describe() {
                        return { dts: "declare const devshell: unknown;", namespaces: ["fs"] };
                    },
                    async eval(request: CodeEvalRequest) {
                        evalCalls.push(request);
                        return makeEvalResult({ hasValue: true, value: "ok" });
                    },
                },
                server: {
                    async hello() {
                        helloCalls += 1;
                        return {
                            capabilities: ["request", "stream"],
                            protocolVersion: CONTROL_PROTOCOL_VERSION,
                        };
                    },
                },
            }) as never,
        stderr,
        stdout,
    });

    assert.equal(await evalCli.run(["code", "'ok'"]), 0);
    assert.equal(helloCalls, 1);
    assert.equal(evalCalls.length, 1);
    assert.equal(evalCalls[0]?.source, "'ok'");
    assert.equal(stdout.flush(), "ok\n");
    assert.equal(stderr.flush(), "");

    // @<instance> prefix works after global flags and overrides DEVSHELL_INSTANCE.
    const previousEnv = process.env.DEVSHELL_INSTANCE;
    process.env.DEVSHELL_INSTANCE = "env-server";
    try {
        assert.equal(
            await evalCli.run([
                "--output",
                "json",
                "@aromatic-server",
                "code",
                'await devshell.bash.run({ command: "uname -a" })',
            ]),
            0,
        );
        assert.equal(evalCalls.length, 2);
        assert.equal(evalCalls[1]?.instance, "aromatic-server");
        assert.equal(JSON.parse(stdout.flush()).value, "ok");

        // DEVSHELL_INSTANCE is honored when neither -i nor @<instance> is specified.
        assert.equal(await evalCli.run(["code", "'from-env'"]), 0);
        assert.equal(evalCalls.length, 3);
        assert.equal(evalCalls[2]?.instance, "env-server");
        assert.equal(stdout.flush(), "ok\n");
    } finally {
        if (previousEnv === undefined) delete process.env.DEVSHELL_INSTANCE;
        else process.env.DEVSHELL_INSTANCE = previousEnv;
    }
    assert.equal(stderr.flush(), "");
});

test("text output reports truncation on stderr even when the log and value were dropped", async () => {
    const result = makeEvalResult();
    const { context, stdout, stderr } = makeContext({ code: {
        describe: async () => { throw new Error("unexpected describe"); },
        eval: async () => ({ ...result, meta: { ...result.meta, truncatedLogs: true, truncatedValue: true } }),
    } });
    await executeCodeCommand({ kind: "code.eval", input: { kind: "inline-or-file", value: "console.log('x')" } }, context);
    assert.equal(stdout.peek(), "");
    assert.equal(stderr.peek(), "Code Mode logs truncated.\nCode Mode return value truncated.\n");
});
