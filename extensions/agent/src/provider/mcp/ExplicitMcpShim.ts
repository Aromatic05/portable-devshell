import { randomUUID } from "node:crypto";
import {
    createServer,
    type IncomingMessage,
    type Server as HttpServer,
    type ServerResponse,
} from "node:http";

import { toNodeHandler } from "@modelcontextprotocol/node";
import {
    createMcpHandler,
    InMemoryServerEventBus,
    ProtocolError,
    ProtocolErrorCode,
    Server,
    type Tool,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
    AgentTaskHandleRegistry,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createConfigTransport,
    createContextTransport,
    createInstanceTransport,
    createProcessTransport,
    createServerTransport,
    createToolTransport,
    extractAutoSessionTarget,
    hasExplicitAgentTaskCursor,
    hasRemoteInstanceAccess,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    isRecoverableAutoContextError,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
    projectAgentModelTools,
    resolveAutoRemoteWorkspace,
    selectDefaultInstanceName,
    type AgentModelToolDefinitionLike,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    UpstreamMcpRpcError,
    extractContextIdFromToolResult,
    type ExplicitMcpClientLike,
    type UpstreamMcpCallResult,
} from "./ExplicitMcpClient.js";

export interface ExplicitMcpShimOptions {
    /** Expose `code_eval` in addition to the 8 core workspace tools (default: `true`). */
    readonly codeMode?: boolean;
    /** Upstream client override (primarily for testing). */
    readonly client?: ExplicitMcpClientLike;
    /** Remote Control token (used when connecting through the Control channel). */
    readonly controlToken?: string;
    /** Remote Control URL (used when connecting through the Control channel). */
    readonly controlUrl?: string;
    readonly cwd?: string;
    readonly environment?: NodeJS.ProcessEnv;
    /** Target instance name when connecting through the Control channel. */
    readonly instance?: string;
    readonly name?: string;
    /** Enable auto-managed remote instance routing via `instance` (default: `true`). */
    readonly remoteManagement?: boolean;
    /** `<instance>:<workspace>` shorthand. */
    readonly target?: string;
    /** Optional per-session short task handle registry override (primarily for testing). */
    readonly taskHandles?: AgentTaskHandleRegistry;
    readonly version?: string;
    /** Workspace directory bound to this shim session (defaults to `cwd`). */
    readonly workspace?: string;
}

export interface ExplicitMcpShimHandle {
    close(): Promise<void>;
}

export interface ExplicitMcpShimHttpHandle extends ExplicitMcpShimHandle {
    readonly host: string;
    readonly path: string;
    readonly port: number;
    readonly url: string;
}

const DEFAULT_SHIM_NAME = "portable-devshell-agent-shim";
const DEFAULT_SHIM_VERSION = "0.1.3";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const CONTEXT_RETRY_CODES = new Set([
    "mcp.contextExpired",
    "mcp.contextInvalid",
    "mcp.contextWorkspaceRequired",
]);

export function isAgentRemoteManagementEnabled(
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    return isAgentRemoteEnabled(environment);
}

export function parseShimTarget(value: string): {
    instance: string;
    workspace: string;
} {
    if (value.length === 0 || value.trim() !== value) {
        throw new TypeError(
            "Target must not be empty or surrounded by whitespace.",
        );
    }
    const delimiter = value.indexOf(":");
    if (delimiter <= 0) {
        throw new TypeError("Target must use <instance>:<workspace>.");
    }
    const instance = value.slice(0, delimiter);
    const workspace = value.slice(delimiter + 1);
    if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(instance) ||
        workspace.length === 0
    ) {
        throw new TypeError(`Invalid target: ${value}`);
    }
    return { instance, workspace };
}

/**
 * Pi-style auto-managed MCP shim.
 *
 * Connects upstream directly to a local or remote Control channel (with
 * automatic remote `homeDirectory` attachment and entry `[security].remote`
 * ACL enforcement), silently binds `(workspace -> ctxId)`, hides
 * `environ_info`, `environ_remote`, and `ctxId` from the downstream model,
 * exposes the concise Pi toolset (8 core tools + default `code_eval` + default
 * ACL-governed `instance` routing), and injects the managed `ctxId` on every
 * forwarded tool call (auto-renewing if the Context expires).
 */
export class ExplicitMcpShim {
    readonly workspace: string;
    readonly codeMode: boolean;
    readonly remoteManagement: boolean;
    readonly upstreamUrl: string;
    readonly #client: ExplicitMcpClientLike;
    readonly #closeClient?: () => Promise<void>;
    readonly #defaultInstance?: string;
    readonly #name: string;
    readonly #taskHandles: AgentTaskHandleRegistry;
    readonly #updateCursorByPayload: WeakMap<Record<string, JsonValue>, boolean>;
    readonly #version: string;
    #ctxId?: string;
    #contextPromise?: Promise<string>;
    #cachedTools?: readonly AgentModelToolDefinitionLike[];

    private constructor(options: {
        client: ExplicitMcpClientLike;
        closeClient?: () => Promise<void>;
        codeMode: boolean;
        defaultInstance?: string;
        name: string;
        remoteManagement: boolean;
        taskHandles: AgentTaskHandleRegistry;
        updateCursorByPayload: WeakMap<Record<string, JsonValue>, boolean>;
        upstreamUrl: string;
        version: string;
        workspace: string;
    }) {
        this.#client = options.client;
        this.#closeClient = options.closeClient;
        this.codeMode = options.codeMode;
        this.#defaultInstance = options.defaultInstance;
        this.#name = options.name;
        this.remoteManagement = options.remoteManagement;
        this.#taskHandles = options.taskHandles;
        this.#updateCursorByPayload = options.updateCursorByPayload;
        this.upstreamUrl = options.upstreamUrl;
        this.#version = options.version;
        this.workspace = options.workspace;
    }

    static async create(
        options: ExplicitMcpShimOptions = {},
    ): Promise<ExplicitMcpShim> {
        const environment = options.environment ?? process.env;
        const parsedTarget =
            options.target !== undefined
                ? parseShimTarget(options.target)
                : environment.DEVSHELL_AGENT_TARGET !== undefined
                  ? parseShimTarget(environment.DEVSHELL_AGENT_TARGET)
                  : undefined;

        let defaultInstance = options.instance ?? parsedTarget?.instance;
        const workspace =
            options.workspace ??
            parsedTarget?.workspace ??
            options.cwd ??
            environment.PORTABLE_DEVSHELL_WORKSPACE ??
            process.cwd();
        const codeMode = options.codeMode ?? isAgentCodeModeEnabled(environment);
        let remoteManagement =
            options.remoteManagement ??
            isAgentRemoteManagementEnabled(environment);
        const taskHandles = options.taskHandles ?? new AgentTaskHandleRegistry();
        const updateCursorByPayload = new WeakMap<
            Record<string, JsonValue>,
            boolean
        >();

        let client = options.client;
        let closeClient: (() => Promise<void>) | undefined;
        let upstreamUrl = "";
        if (client === undefined) {
            const controlBacked = await openControlBackedMcpClient({
                ...(options.controlToken === undefined
                    ? {}
                    : { controlToken: options.controlToken }),
                ...(options.controlUrl === undefined
                    ? {}
                    : { controlUrl: options.controlUrl }),
                environment,
                ...(defaultInstance === undefined
                    ? {}
                    : { instance: defaultInstance }),
                remoteManagement,
                taskHandles,
                updateCursorByPayload,
                workspace,
            });
            client = controlBacked.client;
            closeClient = controlBacked.close;
            defaultInstance = controlBacked.instance;
            remoteManagement = controlBacked.remoteManagement;
            upstreamUrl = controlBacked.upstreamUrl;
        }

        const shim = new ExplicitMcpShim({
            client,
            ...(closeClient === undefined ? {} : { closeClient }),
            codeMode,
            ...(defaultInstance === undefined ? {} : { defaultInstance }),
            name: options.name ?? DEFAULT_SHIM_NAME,
            remoteManagement,
            taskHandles,
            updateCursorByPayload,
            upstreamUrl: upstreamUrl || "custom-client",
            version: options.version ?? DEFAULT_SHIM_VERSION,
            workspace,
        });
        try {
            await shim.ensureContext();
            await shim.listProjectedTools();
            return shim;
        } catch (error) {
            await shim.close().catch(() => undefined);
            throw error;
        }
    }

    async close(): Promise<void> {
        this.#taskHandles.clear();
        await this.#closeClient?.();
    }

    get ctxId(): string | undefined {
        return this.#ctxId;
    }

    async ensureContext(signal?: AbortSignal): Promise<string> {
        if (this.#ctxId !== undefined) return this.#ctxId;
        if (this.#contextPromise !== undefined) return await this.#contextPromise;
        const promise = this.#openContext(signal).finally(() => {
            if (this.#contextPromise === promise) {
                this.#contextPromise = undefined;
            }
        });
        this.#contextPromise = promise;
        return await promise;
    }

    async listProjectedTools(
        signal?: AbortSignal,
    ): Promise<readonly AgentModelToolDefinitionLike[]> {
        if (this.#cachedTools !== undefined) return this.#cachedTools;
        const upstream = await this.#client.listTools(signal);
        const projected = projectAgentModelTools(
            upstream.map((tool) => ({
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
                name: tool.name,
            })),
            {
                codeMode: this.codeMode,
                remoteManagement: this.remoteManagement,
                taskHandles: true,
            },
        );
        this.#cachedTools = projected;
        return projected;
    }

    async callProjectedTool(
        toolName: string,
        rawArgs: Record<string, JsonValue>,
        signal?: AbortSignal,
    ): Promise<UpstreamMcpCallResult> {
        const visible = await this.listProjectedTools(signal);
        if (!visible.some((tool) => tool.name === toolName)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Unknown tool: ${toolName}`,
            );
        }

        const cleanArgs = stripShimManagedArgs(
            rawArgs,
            this.remoteManagement && toolName !== "code_eval",
        );
        const updateCursor = !hasExplicitAgentTaskCursor(toolName, cleanArgs);
        const preparedValue = prepareAgentModelToolInput(toolName, cleanArgs, {
            ...(this.#defaultInstance === undefined
                ? {}
                : { defaultInstance: this.#defaultInstance }),
            taskHandles: this.#taskHandles,
        });
        const preparedArgs =
            typeof preparedValue === "object" &&
            preparedValue !== null &&
            !Array.isArray(preparedValue)
                ? preparedValue
                : cleanArgs;
        if (
            !this.remoteManagement &&
            typeof preparedArgs.instance === "string" &&
            preparedArgs.instance.trim().length > 0 &&
            preparedArgs.instance.trim() !== this.#defaultInstance
        ) {
            throw new Error(
                `Remote instance routing is disabled for this session (requested "${preparedArgs.instance.trim()}").`,
            );
        }
        const invoke = async (ctxId: string): Promise<UpstreamMcpCallResult> => {
            const payload: Record<string, JsonValue> = {
                ...preparedArgs,
                ctxId,
            };
            this.#updateCursorByPayload.set(payload, updateCursor);
            return await this.#client.callTool(toolName, payload, signal);
        };
        const ctxId = await this.ensureContext(signal);
        try {
            return await invoke(ctxId);
        } catch (error) {
            if (!isRecoverableContextError(error, preparedArgs.instance !== undefined)) {
                throw error;
            }
            this.#ctxId = undefined;
            const renewedCtxId = await this.ensureContext(signal);
            return await invoke(renewedCtxId);
        }
    }

    createDownstreamServer(): Server {
        const instructions = [
            `DevShell workspace ${this.workspace} is already bound to this session.`,
            "Call the provided tools directly using paths relative to the workspace root (or absolute paths); no workspace initialization or ctxId is required.",
            ...(this.codeMode
                ? [
                      "Use `code_eval` when chaining multiple tool steps, aggregating/filtering large files or logs, running concurrent calls, or calling external MCP servers via `devshell.mcp(name)`.",
                  ]
                : []),
            ...(this.remoteManagement
                ? [
                      "Pass `instance` on supported tools (or use `devshell.instance(name)` in `code_eval`) to target an allowed remote instance; remote instances default to their home directory.",
                      "For multi-instance workflows or cross-instance file transfers, load the `devshell-remote` skill via `devshell skill load devshell-remote` in `bash_run`" +
                          (this.codeMode
                              ? " (or `await devshell.skill.load({ name: \"devshell-remote\" })` in `code_eval`)."
                              : "."),
                  ]
                : []),
        ].join(" ");

        const server = new Server(
            { name: this.#name, version: this.#version },
            { capabilities: { tools: {} }, instructions },
        );

        server.setRequestHandler("tools/list", async (_request, ctx) => {
            const tools = await this.listProjectedTools(ctx.mcpReq.signal);
            return { tools: tools.map(toProtocolTool) };
        });

        server.setRequestHandler("tools/call", async (request, ctx) => {
            const rawArgs =
                typeof request.params.arguments === "object" &&
                request.params.arguments !== null &&
                !Array.isArray(request.params.arguments)
                    ? (request.params.arguments as Record<string, JsonValue>)
                    : {};
            try {
                const upstream = await this.callProjectedTool(
                    request.params.name,
                    rawArgs,
                    ctx.mcpReq.signal,
                );
                return {
                    content: upstream.content.map(toDownstreamContentBlock),
                    isError: upstream.isError === true,
                };
            } catch (error) {
                if (error instanceof ProtocolError) throw error;
                return {
                    content: [
                        {
                            text:
                                error instanceof Error
                                    ? error.message
                                    : String(error),
                            type: "text" as const,
                        },
                    ],
                    isError: true,
                };
            }
        });

        return server;
    }

    async #openContext(signal?: AbortSignal): Promise<string> {
        const result = await this.#client.callTool(
            "environ_info",
            { workspace: this.workspace },
            signal,
        );
        if (result.isError === true) {
            const detail = result.content
                .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
                .filter(Boolean)
                .join("\n");
            throw new Error(
                `Failed to initialize DevShell Context for workspace ${this.workspace}: ${detail || "unknown error"}`,
            );
        }
        const ctxId = extractContextIdFromToolResult(result);
        if (ctxId === undefined) {
            throw new Error(
                `Upstream environ_info did not return a ctxId for workspace ${this.workspace}.`,
            );
        }
        this.#ctxId = ctxId;
        return ctxId;
    }
}

export async function startExplicitMcpShimStdio(
    shim: ExplicitMcpShim,
): Promise<ExplicitMcpShimHandle> {
    const server = shim.createDownstreamServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    let closed = false;
    return {
        async close() {
            if (closed) return;
            closed = true;
            await server.close();
        },
    };
}

export async function startExplicitMcpShimHttp(
    shim: ExplicitMcpShim,
    options: { host?: string; path?: string; port?: number } = {},
): Promise<ExplicitMcpShimHttpHandle> {
    const host = options.host ?? "127.0.0.1";
    const requestedPort = options.port ?? 0;
    const path = normalizeRoutePath(options.path ?? "/mcp");
    const bus = new InMemoryServerEventBus();
    const nodeHandler = toNodeHandler(
        createMcpHandler(() => shim.createDownstreamServer(), {
            bus,
            keepAliveMs: 15_000,
            legacy: "stateless",
            responseMode: "auto",
        }),
    );

    const http = createServer((request, response) => {
        const pathname = new URL(
            request.url ?? "/",
            `http://${host}`,
        ).pathname;
        if (pathname !== path) {
            response.writeHead(404, {
                "content-type": "application/json; charset=utf-8",
            });
            response.end(JSON.stringify({ error: "Not found" }));
            return;
        }
        void dispatchHttpRequest(nodeHandler, request, response).catch(
            (error: unknown) => {
                if (response.destroyed) return;
                if (response.headersSent) {
                    response.end();
                    return;
                }
                const status =
                    error instanceof HttpInputError ? error.statusCode : 500;
                response.writeHead(status, {
                    "content-type": "application/json; charset=utf-8",
                });
                response.end(
                    JSON.stringify({
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    }),
                );
            },
        );
    });

    await listen(http, requestedPort, host);
    const address = http.address();
    if (address === null || typeof address === "string") {
        await closeHttpServer(http);
        throw new Error("DevShell MCP shim HTTP server did not obtain a TCP port.");
    }
    const urlHost =
        address.family === "IPv6" ? `[${address.address}]` : address.address;
    let closed = false;
    return {
        host: address.address,
        path,
        port: address.port,
        url: `http://${urlHost}:${address.port}${path}`,
        async close() {
            if (closed) return;
            closed = true;
            await closeHttpServer(http);
        },
    };
}

async function openControlBackedMcpClient(options: {
    controlToken?: string;
    controlUrl?: string;
    environment: NodeJS.ProcessEnv;
    instance?: string;
    remoteManagement: boolean;
    taskHandles: AgentTaskHandleRegistry;
    updateCursorByPayload: WeakMap<Record<string, JsonValue>, boolean>;
    workspace: string;
}): Promise<{
    client: ExplicitMcpClientLike;
    close(): Promise<void>;
    instance: string;
    remoteManagement: boolean;
    upstreamUrl: string;
}> {
    const controlUrl =
        options.controlUrl ?? options.environment.DEVSHELL_CONTROL_URL;
    const controlToken =
        options.controlToken ?? options.environment.DEVSHELL_CONTROL_TOKEN;
    const endpoint = new Endpoint({
        connectChannel: async (signal) =>
            await connectControlChannel(
                {
                    ...(controlToken === undefined ? {} : { controlToken }),
                    ...(controlUrl === undefined ? {} : { controlUrl }),
                    environment: options.environment,
                    ...(options.environment.XDG_RUNTIME_DIR === undefined
                        ? {}
                        : { xdgRuntimeDir: options.environment.XDG_RUNTIME_DIR }),
                },
                signal,
            ),
    });
    let closed = false;
    try {
        const service = createServerTransport(endpoint, { clientKind: "cli" });
        const hello = await service.hello();
        if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
            throw new Error(
                `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
            );
        }
        const [config, instances] = await Promise.all([
            createConfigTransport(endpoint).get(),
            createInstanceTransport(endpoint).listInstances(),
        ]);
        const selectedInstance = selectDefaultInstanceName(
            instances,
            config.instances,
            options.instance,
        );
        const selected = instances.find(
            (candidate) => candidate.name === selectedInstance,
        );
        if (selected === undefined) {
            throw new Error(`Unknown devshell instance: ${selectedInstance}`);
        }
        if (!selected.snapshot.ready) {
            await (await createProcessTransport(endpoint, selectedInstance).start())
                .snapshot;
        }
        const entryConfig = config.instances.find(
            (candidate) => candidate.name === selectedInstance,
        );
        const effectiveRemote =
            options.remoteManagement &&
            hasRemoteInstanceAccess(entryConfig?.security.remote);
        const contextTransport = createContextTransport(endpoint);
        const primaryTool = createToolTransport(endpoint, selectedInstance);
        const opened = await primaryTool.openSession(options.workspace);
        const upstreamTools = opened.tools.map((tool) => ({
            description: tool.description,
            inputSchema: tool.inputSchema,
            name: tool.name,
        }));
        const client: ExplicitMcpClientLike = {
            async initialize() {},
            async listTools() {
                return upstreamTools;
            },
            async callTool(name, args, signal) {
                if (name === "environ_info") {
                    if (contextTransport.ensureAutoSession === undefined) {
                        throw new Error(
                            "Connected Control does not support auto-managed Context sessions.",
                        );
                    }
                    const ensured = await contextTransport.ensureAutoSession(
                        {
                            autoRemote: effectiveRemote,
                            instance: selectedInstance,
                            workspace: opened.workspace,
                        },
                        signal,
                    );
                    return {
                        content: [{ text: `ctxId=${ensured.ctxId}`, type: "text" }],
                    };
                }
                const ctxId =
                    typeof args.ctxId === "string" && args.ctxId.length > 0
                        ? args.ctxId
                        : undefined;
                const { ctxId: _ignoredCtxId, ...argsWithoutCtx } = args;
                const extracted = extractAutoSessionTarget(
                    name,
                    argsWithoutCtx,
                    selectedInstance,
                );
                try {
                    let targetWorkspace = opened.workspace;
                    if (extracted.isRemote) {
                        if (!effectiveRemote) {
                            throw new Error(
                                `Remote instance routing is disabled for ${selectedInstance}.`,
                            );
                        }
                        if (ctxId === undefined) {
                            throw new UpstreamMcpRpcError(
                                -32602,
                                "Context session is required for remote routing.",
                                { code: "mcp.contextExpired" },
                            );
                        }
                        targetWorkspace = await resolveAutoRemoteWorkspace(
                            contextTransport,
                            ctxId,
                            selectedInstance,
                            extracted.targetInstance,
                            signal,
                        );
                    }
                    const transport = extracted.isRemote
                        ? createToolTransport(endpoint, extracted.targetInstance)
                        : primaryTool;
                    const result = await transport.callStreaming(
                        name,
                        extracted.payload,
                        targetWorkspace,
                        {
                            ...(ctxId === undefined
                                ? {}
                                : { ctxId, source: "mcp" as const }),
                            operationId: randomUUID(),
                            recording: "caller",
                            signal,
                        },
                    );
                    const updateCursor =
                        options.updateCursorByPayload.get(args) ??
                        !hasExplicitAgentTaskCursor(name, extracted.payload);
                    return {
                        content: [
                            {
                                text: projectAgentModelToolResult(name, result, {
                                    defaultInstance: selectedInstance,
                                    ...(extracted.isRemote
                                        ? { instance: extracted.targetInstance }
                                        : {}),
                                    taskHandles: options.taskHandles,
                                    updateCursor,
                                }),
                                type: "text",
                            },
                        ],
                    };
                } catch (error) {
                    if (isRecoverableAutoContextError(error)) {
                        throw new UpstreamMcpRpcError(
                            -32602,
                            error instanceof Error ? error.message : String(error),
                            { code: "mcp.contextExpired" },
                        );
                    }
                    throw error;
                }
            },
        };
        return {
            client,
            async close() {
                if (closed) return;
                closed = true;
                try {
                    await primaryTool.closeSession();
                } finally {
                    endpoint.close();
                }
            },
            instance: selectedInstance,
            remoteManagement: effectiveRemote,
            upstreamUrl: `control://${selectedInstance}`,
        };
    } catch (error) {
        if (!closed) {
            closed = true;
            endpoint.close();
        }
        throw error;
    }
}

function stripShimManagedArgs(
    args: Record<string, JsonValue>,
    remoteManagement: boolean,
): Record<string, JsonValue> {
    const cleaned: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(args)) {
        if (key === "ctxId" || key === "purpose" || key === "explanation") {
            continue;
        }
        if (!remoteManagement && key === "instance") {
            continue;
        }
        cleaned[key] = value;
    }
    return cleaned;
}

function isRecoverableContextError(
    error: unknown,
    isRemoteCall: boolean,
): boolean {
    if (!(error instanceof UpstreamMcpRpcError)) return false;
    if (error.remoteCode === undefined) return false;
    if (isRemoteCall && error.remoteCode === "mcp.contextWorkspaceRequired") {
        return false;
    }
    return CONTEXT_RETRY_CODES.has(error.remoteCode);
}

function toProtocolTool(tool: AgentModelToolDefinitionLike): Tool {
    if (
        typeof tool.inputSchema !== "object" ||
        tool.inputSchema === null ||
        Array.isArray(tool.inputSchema)
    ) {
        throw new Error(`Invalid inputSchema for tool ${tool.name}.`);
    }
    return {
        description: tool.description,
        inputSchema: tool.inputSchema as Tool["inputSchema"],
        name: tool.name,
    };
}

function toDownstreamContentBlock(
    block: { readonly [key: string]: unknown; readonly text?: string; readonly type: string },
) {
    if (block.type === "text") {
        return {
            text: typeof block.text === "string" ? block.text : "",
            type: "text" as const,
        };
    }
    if (
        block.type === "image" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
    ) {
        return {
            data: block.data,
            mimeType: block.mimeType,
            type: "image" as const,
        };
    }
    return {
        text: JSON.stringify(block),
        type: "text" as const,
    };
}

function normalizeRoutePath(path: string): string {
    if (!path.startsWith("/") || path.startsWith("//")) {
        throw new TypeError(`Invalid MCP HTTP route path: ${path}`);
    }
    return path;
}

class HttpInputError extends Error {
    constructor(
        readonly statusCode: 400 | 413,
        message: string,
    ) {
        super(message);
    }
}

async function dispatchHttpRequest(
    nodeHandler: ReturnType<typeof toNodeHandler>,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    const method = (request.method ?? "GET").toUpperCase();
    if (method === "POST") {
        const body = await readJsonBody(request);
        await nodeHandler(request, response, body);
        return;
    }
    await nodeHandler(request, response);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
    const header = request.headers["content-length"];
    const encoded = Array.isArray(header) ? header[0] : header;
    if (
        encoded !== undefined &&
        /^\d+$/u.test(encoded) &&
        Number(encoded) > MAX_BODY_BYTES
    ) {
        request.resume();
        throw new HttpInputError(
            413,
            `Request body exceeds ${MAX_BODY_BYTES} bytes.`,
        );
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > MAX_BODY_BYTES) {
            request.resume();
            throw new HttpInputError(
                413,
                `Request body exceeds ${MAX_BODY_BYTES} bytes.`,
            );
        }
        chunks.push(bytes);
    }
    if (chunks.length === 0) return {};
    try {
        return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    } catch {
        throw new HttpInputError(400, "Request body must contain valid JSON.");
    }
}

async function listen(
    server: HttpServer,
    port: number,
    host: string,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
            server.off("listening", onListening);
            reject(error);
        };
        const onListening = () => {
            server.off("error", onError);
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
    });
}

async function closeHttpServer(server: HttpServer): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
        server.close((error) =>
            error === undefined ? resolve() : reject(error),
        );
    });
}
