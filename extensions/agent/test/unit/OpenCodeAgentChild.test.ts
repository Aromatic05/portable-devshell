import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import {
    cp,
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rm,
    writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { AgentProviderRuntimePaths } from "../../src/builtin/provider/AgentProviderRuntimePaths.ts";
import { OPENCODE_PROVIDER_VERSION } from "../../src/provider/opencode/OpenCodeAgentProvider.ts";
import {
    OPENCODE_RUNTIME_VERSION,
    OpenCodeProviderInstaller,
} from "../../src/provider/opencode/OpenCodeProviderInstaller.ts";
import type { OpenCodeChildMessage } from "../../src/provider/opencode/OpenCodeProcessProtocol.ts";

test("OpenCode provider child completes ACP lifecycle using the client-installed runtime", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-opencode-child-"));
    const runtimePaths = new AgentProviderRuntimePaths({
        provider: "opencode",
        rootDirectory: root,
        version: OPENCODE_PROVIDER_VERSION,
    });
    await seedClientOpenCodeRuntime(runtimePaths.prefixDirectory);
    const installation = await new OpenCodeProviderInstaller({
        version: OPENCODE_RUNTIME_VERSION,
    }).ensureInstalled(runtimePaths);
    assert.notEqual(
        installation.command,
        process.platform === "win32"
            ? "C:\\Windows\\opencode.exe"
            : "/usr/bin/opencode",
    );

    const childPath = fileURLToPath(
        new URL(
            "../../src/provider/opencode/OpenCodeAgentChild.ts",
            import.meta.url,
        ),
    );
    const workspaceLoader = new URL(
        "../RegisterWorkspacePackages.mjs",
        import.meta.url,
    ).href;
    const child = fork(childPath, ["10000"], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        },
        execArgv: ["--import", "tsx", "--import", workspaceLoader],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
    });

    try {
        child.send({
            command: installation.command,
            id: "init-real",
            localCwd: join(root, "cwd"),
            modelTools: [],
            stateDirectory: runtimePaths.stateDirectory,
            type: "init",
        });
        const ready = await nextMessage(
            child,
            (message) => message.type === "ready" && message.id === "init-real",
        );
        assert.deepEqual(
            ready,
            { id: "init-real", ok: true, type: "ready" },
            stderr,
        );

        child.send({ command: "wait", id: "wait-real", type: "command" });
        const idle = await nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "wait-real",
        );
        assert.deepEqual(
            idle,
            { id: "wait-real", ok: true, type: "result" },
            stderr,
        );

        child.send({ command: "stop", id: "stop-real", type: "command" });
        const stopped = await nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "stop-real",
        );
        assert.deepEqual(
            stopped,
            { id: "stop-real", ok: true, type: "result" },
            stderr,
        );
        child.disconnect();
        await waitForExit(child);
    } finally {
        if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        await rm(root, { force: true, recursive: true });
    }
});

test("OpenCode provider child accepts a new prompt after the previous ACP turn becomes idle", async () => {
    const root = await mkdtemp(
        join(tmpdir(), "devshell-opencode-child-turns-"),
    );
    const localCwd = join(root, "cwd");
    const command = await writeFakeAcpAgent(root, localCwd);
    const childPath = fileURLToPath(
        new URL(
            "../../src/provider/opencode/OpenCodeAgentChild.ts",
            import.meta.url,
        ),
    );
    const workspaceLoader = new URL(
        "../RegisterWorkspacePackages.mjs",
        import.meta.url,
    ).href;
    const child = fork(childPath, ["10000"], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        },
        execArgv: ["--import", "tsx", "--import", workspaceLoader],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
    });

    try {
        child.send({
            command,
            id: "init-turns",
            localCwd,
            modelTools: [],
            stateDirectory: join(root, "state"),
            type: "init",
        });
        const ready = await nextMessage(
            child,
            (message) =>
                message.type === "ready" && message.id === "init-turns",
        );
        assert.deepEqual(
            ready,
            { id: "init-turns", ok: true, type: "ready" },
            stderr,
        );

        for (const turn of ["first", "second"]) {
            child.send({
                command: "prompt",
                id: `prompt-${turn}`,
                message: turn,
                type: "command",
            });
            const prompted = await nextMessage(
                child,
                (message) =>
                    message.type === "result" &&
                    message.id === `prompt-${turn}`,
            );
            assert.deepEqual(
                prompted,
                { id: `prompt-${turn}`, ok: true, type: "result" },
                stderr,
            );

            child.send({
                command: "wait",
                id: `wait-${turn}`,
                type: "command",
            });
            const idle = await nextMessage(
                child,
                (message) =>
                    message.type === "result" && message.id === `wait-${turn}`,
            );
            assert.deepEqual(
                idle,
                { id: `wait-${turn}`, ok: true, type: "result" },
                stderr,
            );
        }

        assert.deepEqual(
            (await readFile(join(root, "prompts.log"), "utf8"))
                .trim()
                .split("\n"),
            ["first", "second"],
        );
        child.send({ command: "stop", id: "stop-turns", type: "command" });
        await nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "stop-turns",
        );
        child.disconnect();
        await waitForExit(child);
    } finally {
        if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        await rm(root, { force: true, recursive: true });
    }
});

test("OpenCode provider child MCP bridge forwards native image blocks from tool.result", async () => {
    const root = await mkdtemp(
        join(tmpdir(), "devshell-opencode-child-image-"),
    );
    const localCwd = join(root, "cwd");
    const sampleBase64 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");
    const mcpResultPath = join(root, "mcp-result.json");
    const command = await writeFakeImageCallingAcpAgent(
        root,
        localCwd,
        mcpResultPath,
    );
    const childPath = fileURLToPath(
        new URL(
            "../../src/provider/opencode/OpenCodeAgentChild.ts",
            import.meta.url,
        ),
    );
    const workspaceLoader = new URL(
        "../RegisterWorkspacePackages.mjs",
        import.meta.url,
    ).href;
    const child = fork(childPath, ["10000"], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        },
        execArgv: ["--import", "tsx", "--import", workspaceLoader],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
    });

    try {
        child.send({
            command,
            id: "init-img",
            localCwd,
            modelTools: [
                {
                    description: "Read files",
                    inputSchema: {
                        properties: {
                            files: {
                                items: {
                                    properties: { path: { type: "string" } },
                                    required: ["path"],
                                    type: "object",
                                },
                                type: "array",
                            },
                        },
                        required: ["files"],
                        type: "object",
                    },
                    name: "file_read",
                },
            ],
            stateDirectory: join(root, "state"),
            type: "init",
        });
        const ready = await nextMessage(
            child,
            (message) =>
                message.type === "ready" && message.id === "init-img",
        );
        assert.deepEqual(
            ready,
            { id: "init-img", ok: true, type: "ready" },
            stderr,
        );

        const promptResultPromise = nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "prompt-img",
        );
        const toolCallPromise = nextMessage(
            child,
            (message) => message.type === "tool.call",
        );
        child.send({
            command: "prompt",
            id: "prompt-img",
            message: "inspect diagram.png",
            type: "command",
        });
        await promptResultPromise;
        const toolCall = await toolCallPromise;
        assert.equal(toolCall.type, "tool.call");
        assert.equal(toolCall.toolName, "file_read");
        child.send({
            callId: toolCall.callId,
            images: [{ data: sampleBase64, mimeType: "image/png" }],
            ok: true,
            result: "file=diagram.png view=image mediaType=image/png",
            type: "tool.result",
        });

        child.send({ command: "wait", id: "wait-img", type: "command" });
        await nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "wait-img",
        );

        const mcpResponse = JSON.parse(
            await readFile(mcpResultPath, "utf8"),
        ) as {
            result?: {
                content?: Array<Record<string, unknown>>;
            };
        };
        assert.deepEqual(mcpResponse.result?.content, [
            {
                text: "file=diagram.png view=image mediaType=image/png",
                type: "text",
            },
            {
                data: sampleBase64,
                mimeType: "image/png",
                type: "image",
            },
        ]);

        child.send({ command: "stop", id: "stop-img", type: "command" });
        await nextMessage(
            child,
            (message) =>
                message.type === "result" && message.id === "stop-img",
        );
        child.disconnect();
        await waitForExit(child);
    } finally {
        if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        await rm(root, { force: true, recursive: true });
    }
});

async function writeFakeImageCallingAcpAgent(
    root: string,
    localCwd: string,
    mcpResultPath: string,
): Promise<string> {
    const command = join(root, "fake-opencode-img-acp.mjs");
    const sdk = import.meta.resolve("@agentclientprotocol/sdk");
    const body = `
const { writeFile } = await import("node:fs/promises");
const { Readable, Writable } = await import("node:stream");
const acp = await import(${JSON.stringify(sdk)});

let mcpUrl = "";
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
acp.agent({ name: "fake-opencode-img" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => ({
        agentCapabilities: { loadSession: false },
        authMethods: [],
        protocolVersion: params.protocolVersion,
    }))
    .onRequest(acp.methods.agent.session.new, ({ params }) => {
        mcpUrl = params.mcpServers?.[0]?.url ?? "";
        return { sessionId: "fake-img-session" };
    })
    .onRequest(acp.methods.agent.session.prompt, async () => {
        const post = async (payload) => {
            const res = await fetch(mcpUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "accept": "application/json, text/event-stream",
                    "mcp-protocol-version": "2025-03-26",
                },
                body: JSON.stringify(payload),
            });
            const raw = await res.text();
            if (!res.ok) {
                process.stderr.write("MCP HTTP " + res.status + ": " + raw + "\\n");
                return { httpStatus: res.status, raw };
            }
            if (raw.trim().length === 0) return {};
            if (raw.includes("data:")) {
                const line = raw.split("\\n").filter((l) => l.startsWith("data:")).at(-1);
                return JSON.parse(line.slice(5).trim());
            }
            return JSON.parse(raw);
        };
        const initRes = await post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "fake-opencode", version: "0.0.1" },
            },
        });
        if (initRes.error) process.stderr.write("MCP init error: " + JSON.stringify(initRes) + "\\n");
        await post({
            jsonrpc: "2.0",
            method: "notifications/initialized",
            params: {},
        });
        const callRes = await post({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
                name: "file_read",
                arguments: { files: [{ path: "diagram.png" }] },
            },
        });
        if (callRes.error) process.stderr.write("MCP call error: " + JSON.stringify(callRes) + "\\n");
        await writeFile(${JSON.stringify(mcpResultPath)}, JSON.stringify(callRes), "utf8");
        return { stopReason: "end_turn" };
    })
    .onNotification(acp.methods.agent.session.cancel, () => {})
    .connect(stream);
`;
    if (process.platform === "win32") {
        await mkdir(localCwd, { recursive: true });
        await writeFile(
            join(localCwd, "acp"),
            `(async () => { ${body} })().catch((e) => { process.stderr.write(String(e) + "\\n"); process.exitCode = 1; });\n`,
            "utf8",
        );
        return process.execPath;
    }
    await writeFile(command, `#!/usr/bin/env node\n${body}`, "utf8");
    await chmod(command, 0o755);
    return command;
}

async function writeFakeAcpAgent(
    root: string,
    localCwd: string,
): Promise<string> {
    const command = join(root, "fake-opencode-acp.mjs");
    const sdk = import.meta.resolve("@agentclientprotocol/sdk");
    const logPath = join(root, "prompts.log");
    if (process.platform === "win32") {
        await mkdir(localCwd, { recursive: true });
        await writeFile(
            join(localCwd, "acp"),
            `const { appendFile } = require("node:fs/promises");
const { Readable, Writable } = require("node:stream");
void import(${JSON.stringify(sdk)})
    .then((acp) => {
        const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
        acp.agent({ name: "fake-opencode" })
            .onRequest(acp.methods.agent.initialize, ({ params }) => ({
                agentCapabilities: { loadSession: false },
                authMethods: [],
                protocolVersion: params.protocolVersion
            }))
            .onRequest(acp.methods.agent.session.new, () => ({ sessionId: "fake-session" }))
            .onRequest(acp.methods.agent.session.prompt, async ({ params }) => {
                const text = params.prompt?.find((block) => block.type === "text")?.text ?? "";
                await appendFile(${JSON.stringify(logPath)}, text + "\\n", "utf8");
                return { stopReason: "end_turn" };
            })
            .onNotification(acp.methods.agent.session.cancel, () => {})
            .connect(stream);
    })
    .catch((error) => {
        process.stderr.write(String(error) + "\\n");
        process.exitCode = 1;
    });
`,
            "utf8",
        );
        return process.execPath;
    }
    await writeFile(
        command,
        `#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdk)};

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
acp.agent({ name: "fake-opencode" })
    .onRequest(acp.methods.agent.initialize, ({ params }) => ({
        agentCapabilities: { loadSession: false },
        authMethods: [],
        protocolVersion: params.protocolVersion
    }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId: "fake-session" }))
    .onRequest(acp.methods.agent.session.prompt, async ({ params }) => {
        const text = params.prompt?.find((block) => block.type === "text")?.text ?? "";
        await appendFile(${JSON.stringify(logPath)}, text + "\\n", "utf8");
        return { stopReason: "end_turn" };
    })
    .onNotification(acp.methods.agent.session.cancel, () => {})
    .connect(stream);
`,
        "utf8",
    );
    await chmod(command, 0o755);
    return command;
}

function nextMessage(
    child: ChildProcess,
    predicate: (message: OpenCodeChildMessage) => boolean,
): Promise<OpenCodeChildMessage> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(
                new Error(
                    "Timed out waiting for OpenCode provider child message.",
                ),
            );
        }, 30_000);
        const cleanup = () => {
            clearTimeout(timeout);
            child.off("message", onMessage);
            child.off("exit", onExit);
        };
        const onMessage = (value: unknown) => {
            const message = value as OpenCodeChildMessage;
            if (!predicate(message)) return;
            cleanup();
            resolve(message);
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            cleanup();
            reject(
                new Error(
                    `OpenCode provider child exited early (${String(code)}/${String(signal)}).`,
                ),
            );
        };
        child.on("message", onMessage);
        child.once("exit", onExit);
    });
}

async function seedClientOpenCodeRuntime(prefix: string): Promise<void> {
    const requireFromAgent = createRequire(
        new URL("../../package.json", import.meta.url),
    );
    await mkdir(join(prefix, "node_modules"), { recursive: true });
    await writeFile(
        join(prefix, "package.json"),
        JSON.stringify({ private: true, type: "module" }),
        "utf8",
    );
    const packageManifest = requireFromAgent.resolve("opencode-ai/package.json");
    await cp(
        dirname(packageManifest),
        join(prefix, "node_modules", "opencode-ai"),
        {
            dereference: true,
            recursive: true,
        },
    );
    const dependencyNodeModules = dirname(dirname(packageManifest));
    for (const name of await readdir(dependencyNodeModules)) {
        if (!name.startsWith("opencode-")) continue;
        await cp(join(dependencyNodeModules, name), join(prefix, "node_modules", name), {
            dereference: true,
            recursive: true,
        });
    }
}

function waitForExit(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null)
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            child.kill("SIGKILL");
            reject(
                new Error(
                    "OpenCode provider child did not exit after IPC disconnect.",
                ),
            );
        }, 5_000);
        child.once("exit", () => {
            clearTimeout(timeout);
            resolve();
        });
        child.once("error", (error) => {
            clearTimeout(timeout);
            reject(error);
        });
    });
}
