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
    DEVSHELL_CORE_DIRECT_TOOLS,
    HIDDEN_INTERNAL_BRIDGE_TOOLS,
    INSTANCE_PROPERTY_DESCRIPTION,
    InstanceAccessDeniedError,
    ToolUnavailableError,
    assertInstanceAllowed,
    extractRequestedInstance,
    filterAllowedInstances,
    isControlOfflineError,
    isLocalBuiltinBridgeTool,
    projectBridgeTools,
    resolveEffectiveAllowedInstances,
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
            ["environ_info", "ds_environ_info"],
            ["environ_remote", "ds_environ_remote"],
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
        ]);
        // When supportsRemote === false, `instance` property must be stripped from inputSchema
        // and `ds_instance_list` is omitted unless `includeInstanceList: true` is explicitly set.
        const bashTool = projected.find((tool) => tool.name === "ds_bash_run");
        assert.equal(bashTool?.supportsRemote, false);
        const bashProps = (bashTool?.inputSchema as { properties?: Record<string, unknown> })
            ?.properties;
        assert.ok(bashProps);
        assert.equal("instance" in bashProps, false);
        assert.equal("command" in bashProps, true);

        const withExplicitList = projectBridgeTools(tools, {
            executionMode: "devshell-strict",
            excludeLocalBuiltins: true,
            remoteManagement: false,
            includeInstanceList: true,
            primaryInstance: "local",
        });
        assert.ok(withExplicitList.some((tool) => tool.name === "ds_instance_list"));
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
        const instanceProp = (
            bashTool?.inputSchema as {
                properties?: { instance?: { type?: string; description?: string } };
            }
        )?.properties?.instance;
        assert.equal(instanceProp?.type, "string");
        assert.equal(instanceProp?.description, INSTANCE_PROPERTY_DESCRIPTION);
        // Original inputSchema must not be mutated
        const rawBash = tools.find((tool) => tool.name === "ds_bash_run");
        const rawInstanceProp = (
            rawBash?.inputSchema as { properties?: { instance?: { description?: string } } }
        )?.properties?.instance;
        assert.equal(rawInstanceProp?.description, undefined);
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

        // ds_code_eval is retained unless explicitly disallowed by policy (`codeMode: false`),
        // and still enforces allowedInstances + non-remote execution.
        assert.equal(
            surface.tools.some((tool) => tool.name === "ds_code_eval"),
            true,
        );
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_code_eval",
                    input: { source: "1 + 1" },
                    instance: "gpu-box",
                }),
            verifyNoLeak,
        );

        // When policy explicitly sets codeMode: false, ds_code_eval is hidden and unavailable.
        const noCodeSurface = new BridgeToolSurface({
            client,
            session,
            executionMode: "devshell-strict",
            allowedInstances: ["local", "gpu-box"],
            codeMode: false,
        });
        assert.equal(
            noCodeSurface.tools.some((tool) => tool.name === "ds_code_eval"),
            false,
        );
        await assert.rejects(
            () =>
                noCodeSurface.callTool({
                    toolName: "ds_code_eval",
                    input: { source: "1 + 1" },
                }),
            ToolUnavailableError,
        );

        // Unauthorized remote instance embedded in file_edit changes header (first line OR multi-hunk later lines) is rejected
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
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_file_edit",
                    input: {
                        changes:
                            "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\ninstance: prod-secret\n*** Begin Patch\n*** End Patch",
                    },
                }),
            verifyNoLeak,
        );

        // ds_environ_info and ds_environ_remote are ALWAYS hard-hidden even if upstream returns them
        const envInfoTool: BridgeToolDefinition = {
            name: "ds_environ_info",
            devshellName: "environ_info",
            description: "Inspect environment",
            inputSchema: { type: "object", properties: {} },
            supportsRemote: false,
        };
        const envRemoteTool: BridgeToolDefinition = {
            name: "ds_environ_remote",
            devshellName: "environ_remote",
            description: "Manage remote environment",
            inputSchema: {
                type: "object",
                properties: { command: { type: "string" }, handle: { type: "string" } },
            },
            supportsRemote: true,
        };
        const envRemoteSession = new FakeControlSession({
            instance: "local",
            workspace: "/repo",
            remoteManagement: true,
            extraTools: [envInfoTool, envRemoteTool],
        });
        const envRemoteSurface = new BridgeToolSurface({
            client,
            session: envRemoteSession,
            executionMode: "devshell-strict",
            allowedInstances: ["local", "gpu-box"],
        });
        assert.equal(
            envRemoteSurface.tools.some((tool) => tool.name === "ds_environ_info"),
            false,
        );
        assert.equal(
            envRemoteSurface.tools.some((tool) => tool.name === "ds_environ_remote"),
            false,
        );
        await assert.rejects(
            () =>
                envRemoteSurface.callTool({
                    toolName: "ds_environ_remote",
                    input: { command: "attach", handle: "gpu-box", workspace: "/app" },
                }),
            ToolUnavailableError,
        );
        await assert.rejects(
            () =>
                envRemoteSurface.callTool({
                    toolName: "ds_environ_info",
                    input: {},
                }),
            ToolUnavailableError,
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
        // Multi-hunk file_edit scans later lines, ignores diff body lines (+/-/space), rejects conflicts
        assert.equal(
            extractRequestedInstance({
                toolName: "ds_file_edit",
                input: {
                    changes:
                        "*** Begin Patch\n*** Update File: a.ts\n@@\n+instance: prod-secret\n*** End Patch\ninstance: gpu-box\n*** Begin Patch\n*** End Patch",
                },
            }),
            "gpu-box",
        );
        assert.throws(
            () =>
                extractRequestedInstance({
                    toolName: "ds_file_edit",
                    input: {
                        changes:
                            "instance: gpu-box\n*** Begin Patch\n*** End Patch\ninstance: prod-secret\n*** Begin Patch\n*** End Patch",
                    },
                }),
            InstanceAccessDeniedError,
        );
        assert.equal(
            extractRequestedInstance({
                toolName: "ds_environ_remote",
                input: { command: "attach", handle: "gpu-box" },
            }),
            "gpu-box",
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

    it("starts unready remote targetInstance, honors AbortSignal without poisoning shared reprobe/connect, closes leaked mid-open sessions, resyncs dirty rebind rollback, and detects string structured errors", async () => {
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
        let delayHello = false;
        let releaseHello: (() => void) | undefined;
        const serverRpc = new Rpc(serverEndpoint.bind("server"));
        serverRpc.handle("hello", async () => {
            if (delayHello) {
                await new Promise<void>((resolve) => {
                    releaseHello = resolve;
                });
            }
            return {
                protocolVersion: CONTROL_PROTOCOL_VERSION,
                serverVersion: "0.1.0",
            };
        });

        let gpuReady = false;
        let gpuStartCalls = 0;
        const openSessionCalls: string[] = [];
        let failRollbackWorkspace = false;
        let failNextContextEnsure = false;
        let openSessionPause: (() => void) | undefined;
        let pauseNextOpenSession = false;

        const objectRpc = new Rpc(serverEndpoint.bind("object"));
        objectRpc.handle("invoke", async (req) => {
            const payload = req as {
                path?: string;
                method?: string;
                input?: Record<string, unknown>;
            };
            if (payload.path === "/instances" && payload.method === "list") {
                return [
                    {
                        name: "local",
                        provider: "local",
                        homeDirectory: "/home/dev",
                        snapshot: { ready: true },
                    },
                    {
                        name: "gpu-box",
                        provider: "ssh",
                        homeDirectory: "/home/gpu",
                        snapshot: { ready: gpuReady },
                    },
                ];
            }
            if (payload.path === "/config" && payload.method === "get") {
                return {
                    instances: [
                        { name: "local", provider: "local", security: { remote: "allow" } },
                        { name: "gpu-box", provider: "ssh", security: { remote: "allow" } },
                    ],
                };
            }
            if (payload.path === "/contexts" && payload.method === "ensureAutoSession") {
                if (failNextContextEnsure) {
                    failNextContextEnsure = false;
                    throw new Error("context ensure failed");
                }
                return { ctxId: "ctx-1" };
            }
            if (payload.path === "/contexts" && payload.method === "resolve") {
                return {
                    environments: [{ instance: "gpu-box", workspace: "/home/gpu/work" }],
                };
            }
            return {};
        });

        const { Stream } = await import("@portable-devshell/shared");
        const gpuProcessPort = serverEndpoint.bind("process", "gpu-box");
        const gpuProcessRpc = new Rpc(gpuProcessPort);
        gpuProcessRpc.handle("snapshot", async () => ({
            instance: "gpu-box",
            snapshot: {
                name: "gpu-box",
                lastSeq: 1,
                ready: gpuReady,
                connectionState: gpuReady ? "connected" : "disconnected",
                daemonState: gpuReady ? "running" : "stopped",
                status: gpuReady ? "ready" : "stopped",
            },
        }));
        const gpuProcessStream = new Stream(gpuProcessPort);
        gpuProcessStream.onOpen(async (stream, name) => {
            if (name !== "start") return;
            gpuStartCalls += 1;
            gpuReady = true;
            await stream.close({
                name: "gpu-box",
                lastSeq: 2,
                ready: true,
                connectionState: "connected",
                daemonState: "running",
                status: "ready",
            });
        });

        const localToolPort = serverEndpoint.bind("tool", "local");
        const localToolRpc = new Rpc(localToolPort);
        localToolRpc.handle("openSession", async (req) => {
            const workspace = (req as { workspace: string }).workspace;
            openSessionCalls.push(workspace);
            if (pauseNextOpenSession) {
                pauseNextOpenSession = false;
                await new Promise<void>((resolve) => {
                    openSessionPause = resolve;
                });
            }
            if (failRollbackWorkspace && workspace === "/repo") {
                failRollbackWorkspace = false;
                throw new Error("rollback failed");
            }
            return {
                workspace,
                tools: [
                    {
                        name: "bash_run",
                        description: "Run bash",
                        inputSchema: {
                            type: "object",
                            properties: { command: { type: "string" } },
                        },
                    },
                ],
            };
        });
        localToolRpc.handle("closeSession", async () => ({}));

        const localToolStream = new Stream(localToolPort);
        localToolStream.onOpen(async (stream, name) => {
            if (name !== "callStream") return;
            await stream.close({ error: "string error message" });
        });
        const gpuToolStream = new Stream(serverEndpoint.bind("tool", "gpu-box"));
        gpuToolStream.onOpen(async (stream, name) => {
            if (name !== "callStream") return;
            assert.equal(gpuReady, true, "remote gpu-box must be started before callStream");
            await stream.close({ exitCode: 0, stdout: "gpu-ok" });
        });

        const openChannels: MemoryChannel[] = [];
        const makeConnector = (): ControlIpcConnector =>
            new ControlIpcConnector({
                reprobeIntervalMs: 5_000,
                sessionCloseTimeoutMs: 50,
                connectChannel: async () => {
                    const a = new MemoryChannel();
                    const b = new MemoryChannel();
                    a.link(b);
                    b.link(a);
                    openChannels.push(a);
                    void serverEndpoint.accept(b);
                    return a;
                },
            });

        const connector = makeConnector();
        try {
            // 1. Shared reprobe: aborting Caller 1 does NOT poison Caller 2 or trigger false 5s lockout!
            delayHello = true;
            const c1 = new AbortController();
            const p1 = connector.reprobeIfDisconnected(c1.signal);
            const p2 = connector.reprobeIfDisconnected();
            await new Promise((r) => setTimeout(r, 10));
            c1.abort(new Error("caller1 aborted"));
            await assert.rejects(() => p1, /caller1 aborted/u);
            delayHello = false;
            releaseHello?.();
            assert.equal(await p2, true);
            assert.equal(connector.isConnected(), true);

            // 2. Remote unready targetInstance is started before callStreaming + string error detection
            const session = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
            });
            const remoteRes = await session.callTool({
                toolName: "ds_bash_run",
                input: { command: "nvidia-smi" },
                instance: "gpu-box",
            });
            assert.equal(gpuStartCalls, 1);
            assert.match(remoteRes.text, /gpu-ok/u);

            // String `error` field in structured result sets isError: true
            const errRes = await session.callTool({
                toolName: "ds_bash_run",
                input: { command: "fail" },
            });
            assert.equal(errRes.isError, true);

            // 3. rebindWorkspace rollback failure marks session dirty -> next callTool resyncs via openSession!
            failNextContextEnsure = true;
            failRollbackWorkspace = true;
            await assert.rejects(() => session.rebindWorkspace("/other"), /context ensure failed/u);
            const countBeforeResync = openSessionCalls.length;
            await session.callTool({ toolName: "ds_bash_run", input: { command: "pwd" } });
            assert.equal(openSessionCalls.length, countBeforeResync + 1);
            assert.equal(openSessionCalls[openSessionCalls.length - 1], "/repo");

            await session.close();
        } finally {
            await connector.close();
        }

        // 4. Closing connector mid-openWorkspaceSession closes endpoint immediately (zero socket leak)
        const closingConnector = makeConnector();
        pauseNextOpenSession = true;
        const channelsBefore = openChannels.length;
        const openPromise = closingConnector.openWorkspaceSession({
            instance: "local",
            workspace: "/repo",
        });
        for (let i = 0; i < 30 && openSessionPause === undefined; i += 1) {
            await new Promise((r) => setTimeout(r, 5));
        }
        const closePromise = closingConnector.close();
        openSessionPause?.();
        await assert.rejects(() => openPromise, /closed/u);
        await closePromise;
        assert.equal(openChannels[channelsBefore]?.closed, true);

        gpuToolStream.close();
        localToolStream.close();
        localToolRpc.close();
        gpuProcessStream.close();
        gpuProcessRpc.close();
        objectRpc.close();
        serverRpc.close();
        serverEndpoint.close();
    });
});

describe("Wave 2A tool projection, hidden internal tools, and attachedEnvironments", () => {
    it("exports DEVSHELL_CORE_DIRECT_TOOLS and HIDDEN_INTERNAL_BRIDGE_TOOLS and hard-hides environ_info / environ_remote", () => {
        assert.deepEqual([...DEVSHELL_CORE_DIRECT_TOOLS].sort(), [
            "ds_bash_run",
            "ds_file_edit",
            "ds_file_glob",
            "ds_file_grep",
            "ds_file_read",
        ]);
        assert.deepEqual([...HIDDEN_INTERNAL_BRIDGE_TOOLS].sort(), [
            "ds_environ_info",
            "ds_environ_remote",
        ]);

        const rawTools: BridgeToolDefinition[] = [
            ...makeStandardTools(true),
            {
                name: "environ_info",
                devshellName: "environ_info",
                description: "Internal env info",
                inputSchema: { type: "object", properties: {} },
                supportsRemote: false,
            },
            {
                name: "ds_environ_remote",
                devshellName: "environ_remote",
                description: "Internal remote env",
                inputSchema: { type: "object", properties: {} },
                supportsRemote: true,
            },
            {
                name: "devshell_environ_info",
                devshellName: "environ_info",
                description: "Prefixed internal env info",
                inputSchema: { type: "object", properties: {} },
                supportsRemote: false,
            },
        ];

        for (const executionMode of ["devshell-strict", "local-hybrid"] as const) {
            const projected = projectBridgeTools(rawTools, {
                executionMode,
                remoteManagement: true,
                allowedInstances: ["local", "gpu-box"],
                primaryInstance: "local",
            });
            const names = projected.map((t) => t.name);
            assert.equal(names.includes("ds_environ_info"), false);
            assert.equal(names.includes("ds_environ_remote"), false);
        }
    });

    it("returns [] immediately for devshell-disabled executionMode", () => {
        const tools = makeStandardTools(true);
        const projected = projectBridgeTools(tools, {
            executionMode: "devshell-disabled",
            includeInstanceList: true,
            remoteManagement: true,
            attachedEnvironments: [{ instance: "gpu-box", workspace: "/data" }],
            primaryInstance: "local",
        });
        assert.deepEqual(projected, []);
    });

    it("excludes all 5 local builtins, strips instance, and omits ds_instance_list in local-hybrid single-env projects", () => {
        const tools = makeStandardTools(true);
        for (const attachedEnvironments of [[], [{ instance: "local", workspace: "/repo" }]]) {
            const projected = projectBridgeTools(tools, {
                executionMode: "local-hybrid",
                excludeLocalBuiltins: true,
                remoteManagement: true,
                attachedEnvironments,
                primaryInstance: "local",
            });
            const names = projected.map((t) => t.name);
            assert.deepEqual(names, [
                "ds_task_input",
                "ds_task_inspect",
                "ds_task_manage",
                "ds_code_eval",
            ]);
            for (const tool of projected) {
                assert.equal(tool.supportsRemote, false);
                const props = (tool.inputSchema as { properties?: Record<string, unknown> })
                    ?.properties;
                if (props) {
                    assert.equal("instance" in props, false);
                }
            }
        }

        // Explicit remoteManagement: true + non-empty remote allowedInstances still permits override
        const overridden = projectBridgeTools(tools, {
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: true,
            attachedEnvironments: [],
            allowedInstances: ["local", "gpu-box"],
            primaryInstance: "local",
        });
        assert.ok(overridden.some((t) => t.name === "ds_bash_run" && t.supportsRemote));
        assert.ok(overridden.some((t) => t.name === "ds_instance_list"));
    });

    it("enforces strict primary + attached ACL in BridgeToolSurface and resolveEffectiveAllowedInstances", async () => {
        assert.deepEqual(resolveEffectiveAllowedInstances(undefined, [], "local"), ["local"]);
        assert.deepEqual(
            resolveEffectiveAllowedInstances(
                undefined,
                [{ instance: "gpu-box", workspace: "/data" }],
                "local",
            ),
            ["local", "gpu-box"],
        );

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
            excludeLocalBuiltins: true,
            attachedEnvironments: [{ instance: "gpu-box", workspace: "/data/train" }],
        });

        // Remote-capable builtins + ds_instance_list are exposed when remote attached env exists
        assert.ok(surface.tools.some((t) => t.name === "ds_bash_run" && t.supportsRemote));
        assert.ok(surface.tools.some((t) => t.name === "ds_instance_list"));

        // Primary and attached remote succeed
        const okRes = await surface.callTool({
            toolName: "ds_bash_run",
            input: { command: "nvidia-smi" },
            instance: "gpu-box",
        });
        assert.equal(okRes.text, "ok:ds_bash_run@gpu-box");

        // Unattached remote is strictly rejected
        await assert.rejects(
            () =>
                surface.callTool({
                    toolName: "ds_bash_run",
                    input: { command: "id" },
                    instance: "prod-secret",
                }),
            InstanceAccessDeniedError,
        );

        // ds_instance_list only returns primary + attached
        const listRes = await surface.callTool({ toolName: "ds_instance_list", input: {} });
        assert.ok(listRes.text.includes("local"));
        assert.ok(listRes.text.includes("gpu-box"));
        assert.equal(listRes.text.includes("prod-secret"), false);
    });

    it("routes attachedEnvironments preset workspaces via Control context attach, enforces ACL, and disables remote on empty attachedEnvironments", async () => {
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

        const attachRequests: Array<{ path?: string; input?: Record<string, unknown> }> = [];
        const resolveRequests: Array<Record<string, unknown>> = [];
        const gpuObservedWorkspaces: string[] = [];
        const cpuObservedWorkspaces: string[] = [];

        const objectRpc = new Rpc(serverEndpoint.bind("object"));
        objectRpc.handle("invoke", async (req) => {
            const payload = req as {
                path?: string;
                method?: string;
                input?: Record<string, unknown>;
            };
            if (payload.path === "/instances" && payload.method === "list") {
                return [
                    {
                        name: "local",
                        provider: "local",
                        homeDirectory: "/home/dev",
                        snapshot: { ready: true },
                    },
                    {
                        name: "gpu-box",
                        provider: "ssh",
                        homeDirectory: "/home/gpu",
                        snapshot: { ready: true },
                    },
                    {
                        name: "cpu-box",
                        provider: "ssh",
                        homeDirectory: "/home/cpu",
                        snapshot: { ready: true },
                    },
                    {
                        name: "prod-secret",
                        provider: "ssh",
                        homeDirectory: "/home/prod",
                        snapshot: { ready: true },
                    },
                ];
            }
            if (payload.path === "/config" && payload.method === "get") {
                return {
                    instances: [
                        { name: "local", provider: "local", security: { remote: "allow" } },
                        { name: "gpu-box", provider: "ssh", security: { remote: "allow" } },
                        { name: "cpu-box", provider: "ssh", security: { remote: "allow" } },
                        { name: "prod-secret", provider: "ssh", security: { remote: "allow" } },
                    ],
                };
            }
            if (payload.path === "/contexts" && payload.method === "ensureAutoSession") {
                return { ctxId: "ctx-preset-1" };
            }
            if (payload.path === "/contexts/ctx-preset-1" && payload.method === "attach") {
                attachRequests.push({
                    ...(payload.path === undefined ? {} : { path: payload.path }),
                    ...(payload.input === undefined ? {} : { input: payload.input }),
                });
                const ws =
                    typeof payload.input?.workspace === "string"
                        ? payload.input.workspace
                        : "/home/gpu";
                return {
                    instance: payload.input?.instance,
                    workspace: ws,
                    workspaceBound: true,
                };
            }
            if (payload.path === "/contexts" && payload.method === "resolve") {
                if (payload.input) resolveRequests.push(payload.input);
                return {
                    environments: [{ instance: "cpu-box", workspace: "/home/cpu" }],
                };
            }
            return {};
        });

        const localToolPort = serverEndpoint.bind("tool", "local");
        const localToolRpc = new Rpc(localToolPort);
        localToolRpc.handle("openSession", async (req) => ({
            workspace: (req as { workspace: string }).workspace,
            tools: [
                {
                    name: "bash_run",
                    description: "Run bash",
                    inputSchema: {
                        type: "object",
                        properties: {
                            command: { type: "string" },
                            instance: { type: "string" },
                        },
                    },
                },
            ],
        }));
        localToolRpc.handle("closeSession", async () => ({}));

        const { Stream } = await import("@portable-devshell/shared");
        const gpuToolStream = new Stream(serverEndpoint.bind("tool", "gpu-box"));
        gpuToolStream.onOpen(async (stream, name, payload) => {
            if (name !== "callStream") return;
            const rec = payload as { workspace?: string };
            if (typeof rec.workspace === "string") gpuObservedWorkspaces.push(rec.workspace);
            await stream.close({ exitCode: 0, stdout: `gpu@${rec.workspace}` });
        });
        const cpuToolStream = new Stream(serverEndpoint.bind("tool", "cpu-box"));
        cpuToolStream.onOpen(async (stream, name, payload) => {
            if (name !== "callStream") return;
            const rec = payload as { workspace?: string };
            if (typeof rec.workspace === "string") cpuObservedWorkspaces.push(rec.workspace);
            await stream.close({ exitCode: 0, stdout: `cpu@${rec.workspace}` });
        });

        const connector = new ControlIpcConnector({
            sessionCloseTimeoutMs: 50,
            connectChannel: async () => {
                const a = new MemoryChannel();
                const b = new MemoryChannel();
                a.link(b);
                b.link(a);
                void serverEndpoint.accept(b);
                return a;
            },
        });

        try {
            // 1. Empty attachedEnvironments disables remoteManagement and enforces primary-only ACL
            const singleSession = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
                attachedEnvironments: [],
            });
            assert.equal(singleSession.remoteManagement, false);
            const singleBash = singleSession.tools.find((t) => t.name === "ds_bash_run");
            assert.equal(singleBash?.supportsRemote, false);
            const singleProps = (
                singleBash?.inputSchema as { properties?: Record<string, unknown> }
            )?.properties;
            assert.equal(singleProps && "instance" in singleProps, false);
            await assert.rejects(
                () =>
                    singleSession.callTool({
                        toolName: "ds_bash_run",
                        input: { command: "id" },
                        instance: "gpu-box",
                    }),
                InstanceAccessDeniedError,
            );
            await singleSession.close();

            // 2. Remote attachedEnvironments enables remoteManagement, routes preset workspace via attach,
            //    falls back to resolveAutoRemoteWorkspace when workspace is omitted, and blocks unattached instances
            const multiSession = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
                attachedEnvironments: [
                    { instance: "gpu-box", workspace: "  /data/train  " },
                    { instance: "cpu-box" },
                ],
            });
            assert.equal(multiSession.remoteManagement, true);

            const gpuRes = await multiSession.callTool({
                toolName: "ds_bash_run",
                input: { command: "pwd" },
                instance: "gpu-box",
            });
            assert.match(gpuRes.text, /gpu@\/data\/train/u);
            assert.deepEqual(gpuObservedWorkspaces, ["/data/train"]);
            assert.equal(attachRequests.length, 1);
            assert.equal(attachRequests[0]?.path, "/contexts/ctx-preset-1");
            assert.deepEqual(attachRequests[0]?.input, {
                instance: "gpu-box",
                workspace: "/data/train",
            });

            // Fallback to resolveAutoRemoteWorkspace when attached env has no preset workspace
            const cpuRes = await multiSession.callTool({
                toolName: "ds_bash_run",
                input: { command: "pwd" },
                instance: "cpu-box",
            });
            assert.match(cpuRes.text, /cpu@\/home\/cpu/u);
            assert.deepEqual(cpuObservedWorkspaces, ["/home/cpu"]);
            assert.equal(resolveRequests.length, 1);
            assert.equal(resolveRequests[0]?.instance, "cpu-box");

            // Unattached remote instance is rejected by ACL
            await assert.rejects(
                () =>
                    multiSession.callTool({
                        toolName: "ds_bash_run",
                        input: { command: "id" },
                        instance: "prod-secret",
                    }),
                InstanceAccessDeniedError,
            );

            await multiSession.close();
        } finally {
            await connector.close();
            cpuToolStream.close();
            gpuToolStream.close();
            localToolRpc.close();
            objectRpc.close();
            serverRpc.close();
            serverEndpoint.close();
        }
    });

    it("treats local-only attachedEnvironments as zero remotes even when primaryInstance is omitted", () => {
        const tools = makeStandardTools(true);
        const projected = projectBridgeTools(tools, {
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: true,
            attachedEnvironments: [{ instance: "local", workspace: "/repo" }],
        });
        assert.deepEqual(
            projected.map((t) => t.name),
            ["ds_task_input", "ds_task_inspect", "ds_task_manage", "ds_code_eval"],
        );
        for (const tool of projected) {
            assert.equal(tool.supportsRemote, false);
            const props = (tool.inputSchema as { properties?: Record<string, unknown> })
                ?.properties;
            if (props) {
                assert.equal("instance" in props, false);
            }
        }
    });
});
