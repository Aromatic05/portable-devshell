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
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createConfigTransport,
    createInstanceTransport,
    createServerTransport,
    isAgentCodeModeEnabled,
    projectAgentModelTools,
    type AgentModelToolDefinitionLike,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    ExplicitMcpClient,
    UpstreamMcpRpcError,
    extractContextIdFromToolResult,
    type ExplicitMcpClientLike,
    type UpstreamMcpCallResult,
} from "./ExplicitMcpClient.js";

export interface ExplicitMcpShimOptions {
    /** Expose `code_eval` in addition to the 8 core workspace tools. */
    readonly codeMode?: boolean;
    /** Upstream `/explicit` client override (primarily for testing). */
    readonly client?: ExplicitMcpClientLike;
    /** Remote Control token (used only when auto-discovering MCP URL). */
    readonly controlToken?: string;
    /** Remote Control URL (used only when auto-discovering MCP URL). */
    readonly controlUrl?: string;
    readonly cwd?: string;
    readonly environment?: NodeJS.ProcessEnv;
    /** Target instance name when auto-discovering the local/remote `/explicit` URL. */
    readonly instance?: string;
    readonly name?: string;
    /** Expose `environ_remote` and retain the `instance` routing field on tools. */
    readonly remoteManagement?: boolean;
    /** `<instance>:<workspace>` shorthand. */
    readonly target?: string;
    /** Bearer token for the upstream `/explicit` HTTP MCP endpoint. */
    readonly token?: string;
    /** Explicit upstream `/<instance>/mcp/explicit` URL (local or remote). */
    readonly url?: string;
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
    const raw = environment.DEVSHELL_AGENT_REMOTE?.trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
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
 * Pi-style `ctxId`-bridging MCP shim.
 *
 * Connects upstream to a DevShell lightweight `/<instance>/mcp/explicit` endpoint
 * (local or remote), silently binds `(workspace -> ctxId)` via `environ_info`,
 * hides `environ_info` and `ctxId` from the downstream model, exposes only the
 * concise Pi toolset (8 core tools + optional `code_eval` + optional
 * `environ_remote` / `instance`), and injects the managed `ctxId` on every
 * forwarded tool call (auto-renewing if the Context expires).
 */
export class ExplicitMcpShim {
    readonly workspace: string;
    readonly codeMode: boolean;
    readonly remoteManagement: boolean;
    readonly upstreamUrl: string;
    readonly #client: ExplicitMcpClientLike;
    readonly #name: string;
    readonly #version: string;
    #ctxId?: string;
    #contextPromise?: Promise<string>;
    #cachedTools?: readonly AgentModelToolDefinitionLike[];

    private constructor(options: {
        client: ExplicitMcpClientLike;
        codeMode: boolean;
        name: string;
        remoteManagement: boolean;
        upstreamUrl: string;
        version: string;
        workspace: string;
    }) {
        this.#client = options.client;
        this.codeMode = options.codeMode;
        this.#name = options.name;
        this.remoteManagement = options.remoteManagement;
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

        const instance = options.instance ?? parsedTarget?.instance;
        const workspace =
            options.workspace ??
            parsedTarget?.workspace ??
            options.cwd ??
            environment.PORTABLE_DEVSHELL_WORKSPACE ??
            process.cwd();
        const codeMode = options.codeMode ?? isAgentCodeModeEnabled(environment);
        const remoteManagement =
            options.remoteManagement ??
            isAgentRemoteManagementEnabled(environment);

        let client = options.client;
        let upstreamUrl = options.url ?? environment.DEVSHELL_MCP_URL ?? "";
        if (client === undefined) {
            if (upstreamUrl.trim().length === 0) {
                upstreamUrl = await discoverExplicitMcpUrl({
                    ...(options.controlToken === undefined
                        ? {}
                        : { controlToken: options.controlToken }),
                    ...(options.controlUrl === undefined
                        ? {}
                        : { controlUrl: options.controlUrl }),
                    environment,
                    ...(instance === undefined ? {} : { instance }),
                });
            }
            const token = options.token ?? environment.DEVSHELL_MCP_TOKEN;
            client = new ExplicitMcpClient({
                ...(token === undefined ? {} : { token }),
                url: upstreamUrl,
            });
        }

        const shim = new ExplicitMcpShim({
            client,
            codeMode,
            name: options.name ?? DEFAULT_SHIM_NAME,
            remoteManagement,
            upstreamUrl: upstreamUrl || "custom-client",
            version: options.version ?? DEFAULT_SHIM_VERSION,
            workspace,
        });
        await shim.ensureContext();
        await shim.listProjectedTools();
        return shim;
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

        const cleanArgs = stripShimManagedArgs(rawArgs, this.remoteManagement);
        const ctxId = await this.ensureContext(signal);
        try {
            return await this.#client.callTool(
                toolName,
                { ...cleanArgs, ctxId },
                signal,
            );
        } catch (error) {
            if (!isRecoverableContextError(error)) throw error;
            this.#ctxId = undefined;
            const renewedCtxId = await this.ensureContext(signal);
            return await this.#client.callTool(
                toolName,
                { ...cleanArgs, ctxId: renewedCtxId },
                signal,
            );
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
                      "Use `environ_remote` to attach or mask remote instances, and pass `instance` when targeting a remote instance.",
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

async function discoverExplicitMcpUrl(options: {
    controlToken?: string;
    controlUrl?: string;
    environment: NodeJS.ProcessEnv;
    instance?: string;
}): Promise<string> {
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
        if (!config.mcp.enabled) {
            throw new Error(
                "Control MCP server is disabled. Enable mcp.enabled in Control config or pass --url.",
            );
        }
        const selectedInstance = selectInstanceName(
            options.instance,
            instances,
            config.instances,
        );
        const host = normalizeClientHost(config.mcp.listenHost);
        return `http://${host}:${config.mcp.listenPort}/${selectedInstance}/mcp/explicit`;
    } finally {
        endpoint.close();
    }
}

function selectInstanceName(
    requested: string | undefined,
    instances: readonly {
        enabled?: boolean;
        name: string;
        snapshot: { ready: boolean };
    }[],
    configuredInstances?: readonly {
        enabled: boolean;
        name: string;
        provider: string;
    }[],
): string {
    if (requested !== undefined) {
        if (!instances.some((entry) => entry.name === requested)) {
            throw new Error(`Unknown devshell instance: ${requested}`);
        }
        return requested;
    }
    const local = instances.find((entry) => entry.name === "local");
    if (local !== undefined) return local.name;
    if (configuredInstances !== undefined) {
        const localProviderNames = new Set(
            configuredInstances
                .filter((entry) => entry.provider === "local")
                .map((entry) => entry.name),
        );
        const localCandidates = instances.filter((entry) =>
            localProviderNames.has(entry.name),
        );
        const enabledLocal = localCandidates.filter(
            (entry) => entry.enabled !== false,
        );
        if (enabledLocal.length === 1) return enabledLocal[0]!.name;
        const readyLocal = enabledLocal.filter((entry) => entry.snapshot.ready);
        if (readyLocal.length === 1) return readyLocal[0]!.name;
        if (localCandidates.length === 1) return localCandidates[0]!.name;
    }
    const ready = instances.filter((entry) => entry.snapshot.ready);
    if (ready.length === 1) return ready[0]!.name;
    if (instances.length === 1) return instances[0]!.name;
    throw new Error(
        instances.length === 0
            ? "No devshell instance is configured."
            : "Multiple devshell instances are available; pass --instance <name>, --target <instance>:<workspace>, or --url.",
    );
}

function normalizeClientHost(listenHost: string): string {
    if (listenHost === "0.0.0.0" || listenHost === "") return "127.0.0.1";
    if (listenHost === "::") return "[::1]";
    return listenHost.includes(":") && !listenHost.startsWith("[")
        ? `[${listenHost}]`
        : listenHost;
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

function isRecoverableContextError(error: unknown): boolean {
    if (!(error instanceof UpstreamMcpRpcError)) return false;
    return (
        error.remoteCode !== undefined &&
        CONTEXT_RETRY_CODES.has(error.remoteCode)
    );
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
