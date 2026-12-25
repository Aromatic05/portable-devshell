import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { JsonValue } from "@portable-devshell/harness-contracts";
import { CONTROL_PROTOCOL_VERSION, ChannelBase, Endpoint, Rpc } from "@portable-devshell/shared";

const TEST_CONTROL_HOST = "@control";

import {
    BRIDGE_INSTANCE_LIST_TOOL_NAME,
    BridgeToolSurface,
    ControlIpcConnector,
    ControlOfflineError,
    InstanceAccessDeniedError,
    ToolUnavailableError,
    assertInstanceAllowed,
    extractRequestedInstance,
    filterAllowedInstances,
    isControlOfflineError,
    isLocalBuiltinBridgeTool,
    projectBridgeTools,
    toBridgeToolName,
    toDevshellToolName,
    type BridgeToolCallRequest,
    type BridgeToolDefinition,
    type BridgeToolResult,
    type ControlBridgeSession,
    type ControlClientLike,
    type ControlInstanceInfo,
    type OpenWorkspaceSessionOptions,
} from "../src/index.js";

function makeStandardTools(remoteManagement: boolean): readonly BridgeToolDefinition[] {
    const entries: Array<[string, boolean]> = [
        ["bash_run", true],
        ["file_read", true],
        ["file_edit", true],
        ["file_glob", true],
        ["file_grep", true],
        ["task_input", true],
        ["task_inspect", true],
        ["task_manage", true],
        ["code_eval", false],
    ];
    return entries.map(([devshellName, supportsRemote]): BridgeToolDefinition => {
        const inputSchema: JsonValue = supportsRemote
            ? {
                  type: "object",
                  properties: {
                      command: { type: "string" },
                      instance: { type: "string" },
                  },
              }
            : { type: "object", properties: {} };
        return {
            name: toBridgeToolName(devshellName),
            devshellName,
            description: `Mock ${devshellName}`,
            inputSchema,
            supportsRemote: remoteManagement && supportsRemote,
        };
    });
}

interface RecordedToolCall {
    readonly toolName: string;
    readonly input: JsonValue;
    readonly instance?: string;
}

class FakeControlSession implements ControlBridgeSession {
    readonly instance: string;
    workspace: string;
    readonly remoteManagement: boolean;
    readonly tools: readonly BridgeToolDefinition[];
    readonly calls: RecordedToolCall[] = [];
    closed = false;

    constructor(options: {
        instance: string;
        workspace: string;
        remoteManagement: boolean;
        extraTools?: readonly BridgeToolDefinition[];
    }) {
        this.instance = options.instance;
        this.workspace = options.workspace;
        this.remoteManagement = options.remoteManagement;
        this.tools = [
            ...makeStandardTools(options.remoteManagement),
            ...(options.extraTools ?? []),
        ];
    }

    async callTool(request: BridgeToolCallRequest): Promise<BridgeToolResult> {
        this.calls.push({
            toolName: request.toolName,
            input: request.input,
            ...(request.instance === undefined ? {} : { instance: request.instance }),
        });
        return {
            text: `ok:${request.toolName}@${request.instance ?? this.instance}`,
            structured: {
                toolName: request.toolName,
                instance: request.instance ?? this.instance,
            },
        };
    }

    async rebindWorkspace(workspace: string): Promise<string> {
        this.workspace = workspace;
        return this.workspace;
    }

    async close(): Promise<void> {
        this.closed = true;
    }
}

class FakeControlClient implements ControlClientLike {
    connected: boolean;
    readonly instances: readonly ControlInstanceInfo[];

    constructor(options: { connected?: boolean; instances?: readonly ControlInstanceInfo[] } = {}) {
        this.connected = options.connected ?? true;
        this.instances = options.instances ?? [
            { name: "local", ready: true, kind: "local", remoteAllowed: true },
            { name: "gpu-box", ready: true, kind: "ssh", remoteAllowed: false },
            { name: "prod-secret", ready: true, kind: "ssh", remoteAllowed: false },
        ];
    }

    isConnected(): boolean {
        return this.connected;
    }

    async listInstances(): Promise<readonly ControlInstanceInfo[]> {
        if (!this.connected) {
            throw new ControlOfflineError();
        }
        return this.instances;
    }

    async openWorkspaceSession(
        options: OpenWorkspaceSessionOptions,
    ): Promise<ControlBridgeSession> {
        if (!this.connected) {
            throw new ControlOfflineError();
        }
        return new FakeControlSession({
            instance: options.instance ?? "local",
            workspace: options.workspace,
            remoteManagement: options.remoteManagement ?? true,
        });
    }

    async close(): Promise<void> {
        this.connected = false;
    }
}

describe("ToolProjection name mapping", () => {
    it("maps all standard DevShell worker tools to ds_* and resolves them back", () => {
        const expected: Array<[string, string]> = [
            ["bash_run", "ds_bash_run"],
            ["file_read", "ds_file_read"],
            ["file_edit", "ds_file_edit"],
            ["file_glob", "ds_file_glob"],
            ["file_grep", "ds_file_grep"],
            ["task_input", "ds_task_input"],
            ["task_inspect", "ds_task_inspect"],
            ["task_manage", "ds_task_manage"],
            ["code_eval", "ds_code_eval"],
        ];

        for (const [devshellName, bridgeName] of expected) {
            assert.equal(toBridgeToolName(devshellName), bridgeName);
            assert.equal(toBridgeToolName(`devshell_${devshellName}`), bridgeName);
            assert.equal(toBridgeToolName(bridgeName), bridgeName);
            assert.equal(toDevshellToolName(bridgeName), devshellName);
            assert.equal(toDevshellToolName(devshellName), devshellName);
        }
    });

    it("handles synthetic ds_instance_list and custom extension tool names cleanly", () => {
        assert.equal(toBridgeToolName("instance_list"), BRIDGE_INSTANCE_LIST_TOOL_NAME);
        assert.equal(toBridgeToolName("ds_instance_list"), BRIDGE_INSTANCE_LIST_TOOL_NAME);
        assert.equal(toDevshellToolName("ds_instance_list"), undefined);
        assert.equal(toDevshellToolName("instance_list"), undefined);

        assert.equal(toBridgeToolName("browser_open"), "ds_browser_open");
        assert.equal(toDevshellToolName("ds_browser_open"), "browser_open");
        assert.equal(toDevshellToolName(""), undefined);
        assert.equal(toDevshellToolName("unknown_tool"), undefined);

        assert.equal(isLocalBuiltinBridgeTool("bash_run"), true);
        assert.equal(isLocalBuiltinBridgeTool("ds_file_edit"), true);
        assert.equal(isLocalBuiltinBridgeTool("ds_code_eval"), false);
        assert.equal(isLocalBuiltinBridgeTool("ds_task_manage"), false);
    });
});

describe("ToolProjection ExecutionMode filtering", () => {
    it("exposes the full DevShell tool surface in devshell-strict mode", () => {
        const tools = makeStandardTools(false);
        const projected = projectBridgeTools(tools, {
            executionMode: "devshell-strict",
            excludeLocalBuiltins: true,
            remoteManagement: false,
            primaryInstance: "local",
        });

        const names = projected.map((tool) => tool.name);
        assert.deepEqual(names, [
            "ds_bash_run",
            "ds_file_read",
            "ds_file_edit",
            "ds_file_glob",
            "ds_file_grep",
            "ds_task_input",
            "ds_task_inspect",
            "ds_task_manage",
            "ds_code_eval",
            "ds_instance_list",
        ]);
        // When supportsRemote === false, `instance` property must be stripped from inputSchema
        const bashTool = projected.find((tool) => tool.name === "ds_bash_run");
        assert.equal(bashTool?.supportsRemote, false);
        const bashProps = (bashTool?.inputSchema as { properties?: Record<string, unknown> })
            ?.properties;
        assert.ok(bashProps);
        assert.equal("instance" in bashProps, false);
        assert.equal("command" in bashProps, true);
    });

    it("filters out local-only file/bash tools in local-hybrid mode when excludeLocalBuiltins is true", () => {
        const customTool: BridgeToolDefinition = {
            name: "ds_browser_navigate",
            devshellName: "browser_navigate",
            description: "Navigate browser",
            inputSchema: { type: "object", properties: {} },
            supportsRemote: false,
        };
        const tools = [...makeStandardTools(false), customTool];
        const projected = projectBridgeTools(tools, {
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: false,
            primaryInstance: "local",
        });

        const names = projected.map((tool) => tool.name);
        assert.deepEqual(names, [
            "ds_task_input",
            "ds_task_inspect",
            "ds_task_manage",
            "ds_code_eval",
            "ds_browser_navigate",
            "ds_instance_list",
        ]);
    });

    it("also excludes file/bash builtins in local-hybrid mode when allowedInstances only permits primaryInstance", () => {
        const tools = makeStandardTools(true);
        const projected = projectBridgeTools(tools, {
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: true,
            allowedInstances: ["local"],
            primaryInstance: "local",
        });

        const names = projected.map((tool) => tool.name);
        assert.deepEqual(names, [
            "ds_task_input",
            "ds_task_inspect",
            "ds_task_manage",
            "ds_code_eval",
            "ds_instance_list",
        ]);
    });

    it("retains remote-capable file/bash tools in local-hybrid mode when remote instances are available", () => {
        const tools = makeStandardTools(true);
        const projected = projectBridgeTools(tools, {
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: true,
            allowedInstances: ["local", "gpu-box"],
            primaryInstance: "local",
        });

        const names = projected.map((tool) => tool.name);
        assert.ok(names.includes("ds_bash_run"));
        assert.ok(names.includes("ds_file_read"));
        assert.ok(names.includes("ds_code_eval"));
        assert.ok(names.includes("ds_task_manage"));
        assert.ok(names.includes("ds_instance_list"));
        const bashTool = projected.find((tool) => tool.name === "ds_bash_run");
        assert.equal(bashTool?.supportsRemote, true);
    });

    it("rejects calls to tools filtered out in local-hybrid mode without invoking the session", async () => {
        const client = new FakeControlClient();
        const session = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: false,
        });
        const surface = new BridgeToolSurface({
            client,
            session,
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
        });

        await assert.rejects(
            () => surface.callTool({ toolName: "ds_bash_run", input: { command: "pwd" } }),
            (error: unknown) => {
                assert.ok(error instanceof ToolUnavailableError);
                assert.equal(error.code, "bridge.toolUnavailable");
                return true;
            },
        );
        assert.equal(session.calls.length, 0);
    });
});

describe("allowedInstances ACL enforcement", () => {
    it("allows calls targeting permitted primary and remote instances", async () => {
        const client = new FakeControlClient();
        const session = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: true,
        });
        const surface = new BridgeToolSurface({
            client,
            session,
            executionMode: "devshell-strict",
            allowedInstances: ["local", "gpu-box"],
        });

        const localResult = await surface.callTool({
            toolName: "ds_bash_run",
            input: { command: "echo hi" },
        });
        assert.equal(localResult.text, "ok:ds_bash_run@local");

        const remoteByParam = await surface.callTool({
            toolName: "ds_bash_run",
            input: { command: "nvidia-smi" },
            instance: "gpu-box",
        });
        assert.equal(remoteByParam.text, "ok:ds_bash_run@gpu-box");

        const remoteByInput = await surface.callTool({
            toolName: "ds_file_read",
            input: { path: "README.md", instance: "gpu-box" },
        });
        assert.equal(remoteByInput.text, "ok:ds_file_read@gpu-box");
        assert.equal(session.calls.length, 3);
    });

    it("rejects unauthorized remote instances without leaking allowed list or instance existence", async () => {
        const client = new FakeControlClient();
        const session = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: true,
        });
        const surface = new BridgeToolSurface({
            client,
            session,
            executionMode: "devshell-strict",
            allowedInstances: ["local", "gpu-box"],
        });

        const verifyNoLeak = (error: unknown): boolean => {
            assert.ok(error instanceof InstanceAccessDeniedError);
            assert.equal(error.code, "bridge.instanceAccessDenied");
            assert.equal(error.message.includes("gpu-box"), false);
            assert.equal(error.message.includes("prod-secret"), false);
            assert.equal(error.message.includes("does-not-exist"), false);
            assert.equal(error.message.includes("local"), false);
            return true;
        };

        // Unauthorized existing instance via request.instance
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_bash_run",
                    input: { command: "cat /etc/passwd" },
                    instance: "prod-secret",
                }),
            verifyNoLeak,
        );

        // Unauthorized existing instance via input.instance
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_file_read",
                    input: { path: "/etc/hosts", instance: "prod-secret" },
                }),
            verifyNoLeak,
        );

        // Nonexistent instance produces the exact same opaque error
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_bash_run",
                    input: { command: "uname -a" },
                    instance: "does-not-exist",
                }),
            verifyNoLeak,
        );

        // Conflicting instance values are rejected before dispatch
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_bash_run",
                    input: { command: "uname -a", instance: "prod-secret" },
                    instance: "gpu-box",
                }),
            verifyNoLeak,
        );

        // When remoteManagement === true and allowedInstances is set, ds_code_eval is hidden/denied
        // to prevent devshell.remote(...) bypass inside the VM.
        assert.equal(
            surface.tools.some((tool) => tool.name === "ds_code_eval"),
            false,
        );
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_code_eval",
                    input: { source: "1 + 1" },
                }),
            ToolUnavailableError,
        );

        // Unauthorized remote instance embedded in file_edit changes header is rejected
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_file_edit",
                    input: {
                        changes: "instance: prod-secret\n*** Begin Patch\n*** End Patch",
                    },
                }),
            verifyNoLeak,
        );

        // Local-only session with allowedInstances still exposes ds_code_eval, and rejects remote instance on it
        const localOnlySession = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: false,
        });
        const localOnlySurface = new BridgeToolSurface({
            client,
            session: localOnlySession,
            executionMode: "devshell-strict",
            allowedInstances: ["local"],
        });
        assert.equal(
            localOnlySurface.tools.some((tool) => tool.name === "ds_code_eval"),
            true,
        );
        await assert.rejects(
            () =>
                localOnlySurface.callTool({
                    toolName: "ds_code_eval",
                    input: { source: "1 + 1" },
                    instance: "gpu-box",
                }),
            verifyNoLeak,
        );

        assert.equal(session.calls.length, 0);
        assert.equal(localOnlySession.calls.length, 0);
    });

    it("filters ds_instance_list results according to allowedInstances", async () => {
        const client = new FakeControlClient();
        const session = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: true,
        });
        const surface = new BridgeToolSurface({
            client,
            session,
            executionMode: "local-hybrid",
            allowedInstances: ["local", "gpu-box"],
        });

        const result = await surface.callTool({
            toolName: "ds_instance_list",
            input: {},
        });

        assert.ok(result.text.includes("local"));
        assert.ok(result.text.includes("gpu-box"));
        assert.equal(result.text.includes("prod-secret"), false);
        assert.deepEqual(
            filterAllowedInstances(client.instances, ["gpu-box"]).map((i) => i.name),
            ["gpu-box"],
        );
    });

    it("validates helper edge cases in extractRequestedInstance and assertInstanceAllowed", () => {
        assert.equal(extractRequestedInstance({ input: { command: "ls" } }), undefined);
        assert.equal(
            extractRequestedInstance({ input: { command: "ls", instance: " gpu-box " } }),
            "gpu-box",
        );
        assert.throws(
            () => extractRequestedInstance({ input: {}, instance: "   " }),
            InstanceAccessDeniedError,
        );
        assert.throws(
            () => extractRequestedInstance({ input: { instance: 123 } }),
            InstanceAccessDeniedError,
        );
        assert.throws(
            () =>
                assertInstanceAllowed("prod-secret", {
                    allowedInstances: ["local"],
                    primaryInstance: "local",
                }),
            InstanceAccessDeniedError,
        );
        // Parses optional first-line `instance: <name>` header in file_edit changes
        assert.equal(
            extractRequestedInstance({
                toolName: "ds_file_edit",
                input: { changes: "instance: gpu-box\n*** Begin Patch\n*** End Patch" },
            }),
            "gpu-box",
        );
        assert.throws(
            () =>
                extractRequestedInstance({
                    toolName: "ds_file_edit",
                    input: { changes: "instance:   \n*** Begin Patch" },
                }),
            InstanceAccessDeniedError,
        );
        assert.throws(
            () =>
                extractRequestedInstance({
                    toolName: "ds_file_edit",
                    instance: "gpu-box",
                    input: { changes: "instance: prod-secret\n*** Begin Patch" },
                }),
            InstanceAccessDeniedError,
        );
    });
});

describe("Graceful offline Control IPC behavior", () => {
    it("reports isConnected() === false and fails gracefully when Control IPC socket is absent", async () => {
        const missingSocketPath = join(tmpdir(), `devshell-missing-${randomUUID()}.sock`);
        const connector = new ControlIpcConnector({
            controlUrl: "",
            socketPath: missingSocketPath,
            environment: {},
        });

        assert.equal(connector.isConnected(), false);

        const online = await connector.probe();
        assert.equal(online, false);
        assert.equal(connector.isConnected(), false);

        await assert.rejects(
            () => connector.listInstances(),
            (error: unknown) => {
                assert.ok(error instanceof ControlOfflineError);
                assert.equal(isControlOfflineError(error), true);
                assert.match(error.message, /offline|unreachable/iu);
                return true;
            },
        );
        assert.equal(connector.isConnected(), false);

        await assert.rejects(
            () => connector.openWorkspaceSession({ workspace: "/tmp" }),
            (error: unknown) => {
                assert.ok(error instanceof ControlOfflineError);
                assert.equal(isControlOfflineError(error), true);
                return true;
            },
        );
        assert.equal(connector.isConnected(), false);

        await connector.close();
        assert.equal(connector.isConnected(), false);
    });

    it("propagates ControlOfflineError cleanly when fake client goes offline", async () => {
        const client = new FakeControlClient({ connected: false });
        assert.equal(client.isConnected(), false);

        await assert.rejects(
            () => client.listInstances(),
            (error: unknown) => isControlOfflineError(error),
        );
        await assert.rejects(
            () => client.openWorkspaceSession({ workspace: "/repo" }),
            (error: unknown) => isControlOfflineError(error),
        );
    });

    it("bounds session.close() on a stalled closeSession RPC and force-closes the endpoint", async () => {
        class MemoryChannel extends ChannelBase {
            #peer?: MemoryChannel;

            link(peer: MemoryChannel): void {
                this.#peer = peer;
            }

            async write(data: Uint8Array): Promise<void> {
                if (this.closed) {
                    throw new Error("Channel closed");
                }
                const copy = Uint8Array.from(data);
                queueMicrotask(() => {
                    this.#peer?.emitData(copy);
                });
            }

            close(error?: Error): void {
                if (this.closed) return;
                this.finish(error);
                this.#peer?.finish(error);
            }
        }

        const serverEndpoint = new Endpoint({ host: TEST_CONTROL_HOST });
        const serverRpc = new Rpc(serverEndpoint.bind("server"));
        serverRpc.handle("hello", async () => ({
            protocolVersion: CONTROL_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
        }));

        const objectRpc = new Rpc(serverEndpoint.bind("object"));
        objectRpc.handle("invoke", async (req) => {
            const payload = req as { path?: string; method?: string };
            if (payload.path === "/instances" && payload.method === "list") {
                return [
                    {
                        name: "local",
                        provider: "local",
                        homeDirectory: "/home/dev",
                        snapshot: { ready: true },
                    },
                ];
            }
            if (payload.path === "/config" && payload.method === "get") {
                return {
                    instances: [
                        {
                            name: "local",
                            provider: "local",
                            security: { remote: "deny" },
                        },
                    ],
                };
            }
            return {};
        });

        let closeSessionCalls = 0;
        const toolRpc = new Rpc(serverEndpoint.bind("tool", "local"));
        toolRpc.handle("openSession", async () => ({
            workspace: "/repo",
            tools: [
                {
                    name: "bash_run",
                    description: "Run bash",
                    inputSchema: { type: "object", properties: { command: { type: "string" } } },
                },
            ],
        }));
        toolRpc.handle("closeSession", async () => {
            closeSessionCalls += 1;
            // Intentionally never resolve to simulate a stalled Control IPC daemon.
            return await new Promise<Record<string, never>>(() => undefined);
        });

        let clientChannelClosed = false;
        const connector = new ControlIpcConnector({
            sessionCloseTimeoutMs: 60,
            connectChannel: async () => {
                const a = new MemoryChannel();
                const b = new MemoryChannel();
                a.link(b);
                b.link(a);
                a.onClose(() => {
                    clientChannelClosed = true;
                });
                void serverEndpoint.accept(b);
                return a;
            },
        });

        try {
            const session = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
            });
            assert.equal(connector.isConnected(), true);

            const startedAt = Date.now();
            await session.close();
            const elapsedMs = Date.now() - startedAt;

            assert.equal(closeSessionCalls, 1);
            assert.equal(clientChannelClosed, true);
            assert.equal(connector.isConnected(), false);
            assert.ok(elapsedMs < 1_000, `Expected bounded close (<1000ms), got ${elapsedMs}ms`);
        } finally {
            await connector.close();
            toolRpc.close();
            objectRpc.close();
            serverRpc.close();
            serverEndpoint.close();
        }
    });

    it("rate-limits reprobeIfDisconnected and recovers automatically when Control restarts", async () => {
        class MemoryChannel extends ChannelBase {
            #peer?: MemoryChannel;

            link(peer: MemoryChannel): void {
                this.#peer = peer;
            }

            async write(data: Uint8Array): Promise<void> {
                if (this.closed) {
                    throw new Error("Channel closed");
                }
                const copy = Uint8Array.from(data);
                queueMicrotask(() => {
                    this.#peer?.emitData(copy);
                });
            }

            close(error?: Error): void {
                if (this.closed) return;
                this.finish(error);
                this.#peer?.finish(error);
            }
        }

        const serverEndpoint = new Endpoint({ host: TEST_CONTROL_HOST });
        const serverRpc = new Rpc(serverEndpoint.bind("server"));
        serverRpc.handle("hello", async () => ({
            protocolVersion: CONTROL_PROTOCOL_VERSION,
            serverVersion: "0.1.0",
        }));

        let fakeNow = 10_000;
        let controlOnline = false;
        let connectAttempts = 0;
        let lastServerChannel: MemoryChannel | undefined;

        const connector = new ControlIpcConnector({
            reprobeIntervalMs: 5_000,
            now: () => fakeNow,
            connectChannel: async () => {
                connectAttempts += 1;
                if (!controlOnline) {
                    const err = new Error("Control offline") as Error & { code: string };
                    err.code = "ENOENT";
                    throw err;
                }
                const a = new MemoryChannel();
                const b = new MemoryChannel();
                a.link(b);
                b.link(a);
                lastServerChannel = b;
                void serverEndpoint.accept(b);
                return a;
            },
        });

        try {
            // 1. Initial offline reprobe fails and records failure timestamp
            assert.equal(await connector.reprobeIfDisconnected(), false);
            assert.equal(connectAttempts, 1);
            assert.equal(connector.isConnected(), false);

            // 2. Within 5s cooldown, reprobeIfDisconnected is rate-limited (no extra connect)
            fakeNow += 2_000;
            assert.equal(await connector.reprobeIfDisconnected(), false);
            assert.equal(connectAttempts, 1);

            // 3. After cooldown expires and Control comes online, reprobeIfDisconnected recovers
            controlOnline = true;
            fakeNow += 3_500;
            assert.equal(await connector.reprobeIfDisconnected(), true);
            assert.equal(connectAttempts, 2);
            assert.equal(connector.isConnected(), true);

            // 4. While connected, reprobeIfDisconnected returns true without reconnecting
            assert.equal(await connector.reprobeIfDisconnected(), true);
            assert.equal(connectAttempts, 2);

            // 5. Simulate Control restart (drop transport), then recover on next reprobe
            lastServerChannel?.close();
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(connector.isConnected(), false);

            assert.equal(await connector.reprobeIfDisconnected(), true);
            assert.equal(connectAttempts, 3);
            assert.equal(connector.isConnected(), true);
        } finally {
            await connector.close();
            serverRpc.close();
            serverEndpoint.close();
        }
    });
});
