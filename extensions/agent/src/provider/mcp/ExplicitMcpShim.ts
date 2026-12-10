import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
    ProtocolError,
    ProtocolErrorCode,
    Server,
    type Tool,
} from "@modelcontextprotocol/server";
import {
    AgentTaskHandleRegistry,
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
    projectAgentModelTools,
    toolSupportsRemoteInstance,
    type AgentModelToolDefinitionLike,
    type AgentToolDefinitionLike,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    openControlWorkerSession,
    parseAgentTarget,
} from "../shared/ControlWorkerSession.js";
import {
    UpstreamMcpRpcError,
    extractContextIdFromToolResult,
    type ExplicitMcpClientLike,
    type UpstreamMcpCallResult,
} from "./ExplicitMcpClient.js";

export {
    startExplicitMcpShimHttp,
    startExplicitMcpShimStdio,
    type ExplicitMcpShimHandle,
    type ExplicitMcpShimHttpHandle,
} from "./ShimTransports.js";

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

interface ShimBackend {
    readonly ctxId: string | undefined;
    readonly defaultInstance?: string;
    readonly remoteManagement: boolean;
    readonly upstreamUrl: string;
    readonly workspace: string;
    ensureContext(signal?: AbortSignal): Promise<string>;
    rebindWorkspace(workspace: string, signal?: AbortSignal): Promise<string>;
    listUpstreamTools(
        signal?: AbortSignal,
    ): Promise<readonly AgentToolDefinitionLike[]>;
    callTool(request: {
        readonly args: Record<string, JsonValue>;
        readonly signal?: AbortSignal;
        readonly toolName: string;
        readonly updateCursor: boolean;
    }): Promise<UpstreamMcpCallResult>;
    close(): Promise<void>;
}

const DEFAULT_SHIM_NAME = "portable-devshell-agent-shim";
const DEFAULT_SHIM_VERSION = "0.1.3";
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
    return parseAgentTarget(value, "Target");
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
    readonly codeMode: boolean;
    readonly remoteManagement: boolean;
    readonly upstreamUrl: string;
    readonly #backend: ShimBackend;
    readonly #name: string;
    readonly #taskHandles: AgentTaskHandleRegistry;
    readonly #version: string;
    readonly #workspaceExplicit: boolean;
    #cachedTools?: readonly AgentModelToolDefinitionLike[];
    #rebindController?: AbortController;
    #rebindQueue: Promise<void> = Promise.resolve();

    private constructor(options: {
        backend: ShimBackend;
        codeMode: boolean;
        name: string;
        taskHandles: AgentTaskHandleRegistry;
        version: string;
        workspaceExplicit: boolean;
    }) {
        this.#backend = options.backend;
        this.codeMode = options.codeMode;
        this.#name = options.name;
        this.remoteManagement = options.backend.remoteManagement;
        this.#taskHandles = options.taskHandles;
        this.upstreamUrl = options.backend.upstreamUrl;
        this.#version = options.version;
        this.#workspaceExplicit = options.workspaceExplicit;
    }

    get workspace(): string {
        return this.#backend.workspace;
    }

    get workspaceExplicit(): boolean {
        return this.#workspaceExplicit;
    }

    static async create(
        options: ExplicitMcpShimOptions = {},
    ): Promise<ExplicitMcpShim> {
        if (options.client !== undefined) {
            return await ExplicitMcpShim.createForClient(
                options.client,
                options,
            );
        }
        const resolved = resolveCommonShimOptions(options);
        const backend = await createControlShimBackend({
            ...(options.controlToken === undefined
                ? {}
                : { controlToken: options.controlToken }),
            ...(options.controlUrl === undefined
                ? {}
                : { controlUrl: options.controlUrl }),
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            environment: resolved.environment,
            ...(resolved.defaultInstance === undefined
                ? {}
                : { instance: resolved.defaultInstance }),
            remoteManagement: resolved.remoteManagement,
            taskHandles: resolved.taskHandles,
            workspace: resolved.workspace,
        });
        return await ExplicitMcpShim.#initializeShim(backend, resolved);
    }

    static async createForClient(
        client: ExplicitMcpClientLike,
        options: Omit<ExplicitMcpShimOptions, "client"> = {},
    ): Promise<ExplicitMcpShim> {
        const resolved = resolveCommonShimOptions(options);
        const backend = createClientShimBackend({
            client,
            ...(resolved.defaultInstance === undefined
                ? {}
                : { defaultInstance: resolved.defaultInstance }),
            remoteManagement: resolved.remoteManagement,
            workspace: resolved.workspace,
        });
        return await ExplicitMcpShim.#initializeShim(backend, resolved);
    }

    static async #initializeShim(
        backend: ShimBackend,
        resolved: ResolvedCommonShimOptions,
    ): Promise<ExplicitMcpShim> {
        const shim = new ExplicitMcpShim({
            backend,
            codeMode: resolved.codeMode,
            name: resolved.name,
            taskHandles: resolved.taskHandles,
            version: resolved.version,
            workspaceExplicit: resolved.workspaceExplicit,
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
        await this.#backend.close();
    }

    get ctxId(): string | undefined {
        return this.#backend.ctxId;
    }

    async ensureContext(signal?: AbortSignal): Promise<string> {
        return await this.#backend.ensureContext(signal);
    }

    async syncWorkspaceFromRoots(
        roots: readonly { readonly name?: string; readonly uri: string }[],
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (this.#workspaceExplicit || signal?.aborted) return false;
        const candidate = resolveWorkspaceFromMcpRoots(roots);
        if (candidate === undefined) {
            return false;
        }
        this.#rebindController?.abort();
        const controller = new AbortController();
        this.#rebindController = controller;
        const rebindSignal =
            signal === undefined
                ? controller.signal
                : AbortSignal.any([signal, controller.signal]);
        const run = this.#rebindQueue.then(async () => {
            if (rebindSignal.aborted || candidate === this.workspace) return false;
            const previousWorkspace = this.workspace;
            try {
                const rebound = await this.#backend.rebindWorkspace(
                    candidate,
                    rebindSignal,
                );
                if (rebound === previousWorkspace) return false;
                this.#taskHandles.clear();
                return true;
            } catch (error) {
                if (rebindSignal.aborted) return false;
                throw error;
            }
        });
        this.#rebindQueue = run.then(
            () => undefined,
            () => undefined,
        );
        return await run;
    }

    async listProjectedTools(
        signal?: AbortSignal,
    ): Promise<readonly AgentModelToolDefinitionLike[]> {
        if (this.#cachedTools !== undefined) return this.#cachedTools;
        const upstream = await this.#backend.listUpstreamTools(signal);
        const projected = projectAgentModelTools(upstream, {
            codeMode: this.codeMode,
            remoteManagement: this.remoteManagement,
            taskHandles: true,
        });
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
            this.remoteManagement && toolSupportsRemoteInstance(toolName),
        );
        const updateCursor = !hasExplicitAgentTaskCursor(toolName, cleanArgs);
        const preparedValue = prepareAgentModelToolInput(toolName, cleanArgs, {
            ...(this.#backend.defaultInstance === undefined
                ? {}
                : { defaultInstance: this.#backend.defaultInstance }),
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
            preparedArgs.instance.trim() !== this.#backend.defaultInstance
        ) {
            throw new Error(
                `Remote instance routing is disabled for this session (requested "${preparedArgs.instance.trim()}").`,
            );
        }
        return await this.#backend.callTool({
            args: preparedArgs,
            ...(signal === undefined ? {} : { signal }),
            toolName,
            updateCursor,
        });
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
                              ? ' (or `await devshell.skill.load({ name: "devshell-remote" })` in `code_eval`).'
                              : "."),
                  ]
                : []),
        ].join(" ");

        const server = new Server(
            { name: this.#name, version: this.#version },
            { capabilities: { tools: {} }, instructions },
        );

        let pendingRootSync: {
            readonly settled: Promise<void>;
            supersede(): void;
        } | undefined;
        const triggerRootSync = (): void => {
            if (this.#workspaceExplicit) return;
            if (server.getClientCapabilities()?.roots === undefined) return;
            const controller = new AbortController();
            const { signal } = controller;
            let settle!: () => void;
            const settled = new Promise<void>((resolve) => { settle = resolve; });
            const previous = pendingRootSync;
            const refresh = {
                settled,
                supersede() {
                    controller.abort();
                    // Wake tools that were already waiting on this generation.
                    settle();
                },
            };
            pendingRootSync = refresh;
            previous?.supersede();
            void (async () => {
                try {
                    const { roots } = await server.listRoots(undefined, { signal });
                    await this.syncWorkspaceFromRoots(roots, signal);
                } catch {
                    // Roots errors leave the last committed workspace in place.
                }
                if (signal.aborted) return;
                // An obsolete workspace preparation may still be rolling back,
                // even if this refresh produced no valid root.
                await this.#rebindQueue;
                if (pendingRootSync === refresh) pendingRootSync = undefined;
                settle();
            })();
        };

        server.oninitialized = () => {
            triggerRootSync();
        };

        server.setNotificationHandler(
            "notifications/roots/list_changed",
            async () => {
                triggerRootSync();
            },
        );

        server.setRequestHandler("tools/list", async (_request, ctx) => {
            const tools = await this.listProjectedTools(ctx.mcpReq.signal);
            return { tools: tools.map(toProtocolTool) };
        });

        server.setRequestHandler("tools/call", async (request, ctx) => {
            while (pendingRootSync !== undefined) {
                await pendingRootSync.settled;
            }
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
}

interface ResolvedCommonShimOptions {
    readonly codeMode: boolean;
    readonly defaultInstance?: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly name: string;
    readonly remoteManagement: boolean;
    readonly taskHandles: AgentTaskHandleRegistry;
    readonly version: string;
    readonly workspace: string;
    readonly workspaceExplicit: boolean;
}

function resolveCommonShimOptions(
    options: Omit<ExplicitMcpShimOptions, "client">,
): ResolvedCommonShimOptions {
    const environment = options.environment ?? process.env;
    const parsedTarget =
        options.target !== undefined
            ? parseShimTarget(options.target)
            : environment.DEVSHELL_AGENT_TARGET !== undefined
              ? parseShimTarget(environment.DEVSHELL_AGENT_TARGET)
              : undefined;
    const defaultInstance = options.instance ?? parsedTarget?.instance;
    const workspaceExplicit =
        options.workspace !== undefined ||
        parsedTarget?.workspace !== undefined ||
        environment.PORTABLE_DEVSHELL_WORKSPACE !== undefined;
    const workspace =
        options.workspace ??
        parsedTarget?.workspace ??
        options.cwd ??
        environment.PORTABLE_DEVSHELL_WORKSPACE ??
        process.cwd();
    return {
        codeMode: options.codeMode ?? isAgentCodeModeEnabled(environment),
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        environment,
        name: options.name ?? DEFAULT_SHIM_NAME,
        remoteManagement:
            options.remoteManagement ??
            isAgentRemoteManagementEnabled(environment),
        taskHandles: options.taskHandles ?? new AgentTaskHandleRegistry(),
        version: options.version ?? DEFAULT_SHIM_VERSION,
        workspace,
        workspaceExplicit,
    };
}

export function resolveWorkspaceFromMcpRoots(
    roots: readonly { readonly name?: string; readonly uri: string }[],
): string | undefined {
    for (const root of roots) {
        if (typeof root.uri !== "string" || !root.uri.startsWith("file://")) {
            continue;
        }
        try {
            const resolved = fileURLToPath(root.uri);
            if (resolved.length > 0) return resolved;
        } catch {
            // Ignore malformed file:// URIs and try the next root.
        }
    }
    return undefined;
}

async function createControlShimBackend(options: {
    readonly controlToken?: string;
    readonly controlUrl?: string;
    readonly cwd?: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly instance?: string;
    readonly remoteManagement: boolean;
    readonly taskHandles: AgentTaskHandleRegistry;
    readonly workspace: string;
}): Promise<ShimBackend> {
    const session = await openControlWorkerSession({
        ...(options.controlToken === undefined
            ? {}
            : { controlToken: options.controlToken }),
        ...(options.controlUrl === undefined
            ? {}
            : { controlUrl: options.controlUrl }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        environment: options.environment,
        ...(options.instance === undefined
            ? {}
            : { instance: options.instance }),
        remoteManagement: options.remoteManagement,
        workspace: options.workspace,
    });
    return {
        get ctxId() {
            return session.autoSession.ctxId;
        },
        defaultInstance: session.instance,
        remoteManagement: session.remoteManagement,
        upstreamUrl: `control://${session.instance}`,
        get workspace() {
            return session.workspace;
        },
        async ensureContext(signal) {
            const ctxId = await session.autoSession.ensureContext(signal);
            if (ctxId === undefined) {
                throw new Error(
                    "Connected Control does not support auto-managed Context sessions.",
                );
            }
            return ctxId;
        },
        async rebindWorkspace(nextWorkspace, signal) {
            if (session.rebindWorkspace === undefined) return session.workspace;
            return await session.rebindWorkspace(nextWorkspace, signal);
        },
        async listUpstreamTools() {
            return session.tools;
        },
        async callTool({ args, signal, toolName, updateCursor }) {
            return await session.autoSession.execute(
                toolName,
                args,
                async ({
                    ctxId,
                    instance: targetInstance,
                    isRemote,
                    payload,
                    workspace,
                }) => {
                    const transport = isRemote
                        ? session.tool(targetInstance)
                        : session.primaryTool;
                    const result = await transport.callStreaming(
                        toolName,
                        payload,
                        workspace,
                        {
                            ...(ctxId === undefined
                                ? {}
                                : { ctxId, source: "mcp" as const }),
                            operationId: randomUUID(),
                            recording: "caller",
                            signal,
                        },
                    );
                    const extracted = extractToolResultPresentation(result);
                    const projectedText = projectAgentModelToolResult(
                        toolName,
                        extracted.structured,
                        {
                            defaultInstance: session.instance,
                            ...(isRemote
                                ? { instance: targetInstance }
                                : {}),
                            taskHandles: options.taskHandles,
                            updateCursor,
                        },
                    );
                    const structuredJson =
                        extracted.texts.length === 0
                            ? undefined
                            : JSON.stringify(extracted.structured);
                    const extraTexts = extracted.texts.filter(
                        (entry) =>
                            entry.length > 0 &&
                            entry !== projectedText &&
                            entry !== structuredJson,
                    );
                    const text = [projectedText, ...extraTexts]
                        .filter(Boolean)
                        .join("\n");
                    return {
                        content: [
                            { text, type: "text" },
                            ...extracted.images.map((image) => ({
                                data: image.data,
                                mimeType: image.mimeType,
                                type: "image",
                            })),
                        ],
                        ...(extracted.isError === true ? { isError: true } : {}),
                    };
                },
                signal,
            );
        },
        close: async () => await session.close(),
    };
}

function createClientShimBackend(options: {
    readonly client: ExplicitMcpClientLike;
    readonly defaultInstance?: string;
    readonly remoteManagement: boolean;
    readonly workspace: string;
}): ShimBackend {
    let currentWorkspace = options.workspace;
    let currentCtxId: string | undefined;
    let contextPromise: Promise<string> | undefined;

    const openContextForWorkspace = async (
        workspace: string,
        signal?: AbortSignal,
    ): Promise<string> => {
        const result = await options.client.callTool(
            "environ_info",
            { workspace },
            signal,
        );
        if (result.isError === true) {
            const detail = result.content
                .map((entry) =>
                    typeof entry.text === "string" ? entry.text : "",
                )
                .filter(Boolean)
                .join("\n");
            throw new Error(
                `Failed to initialize DevShell Context for workspace ${workspace}: ${detail || "unknown error"}`,
            );
        }
        const ctxId = extractContextIdFromToolResult(result);
        if (ctxId === undefined) {
            throw new Error(
                `Upstream environ_info did not return a ctxId for workspace ${workspace}.`,
            );
        }
        return ctxId;
    };

    const ensureContext = async (signal?: AbortSignal): Promise<string> => {
        if (currentCtxId !== undefined) return currentCtxId;
        if (contextPromise !== undefined) return await contextPromise;
        const targetWorkspace = currentWorkspace;
        const promise = openContextForWorkspace(targetWorkspace, signal)
            .then((ctxId) => {
                if (currentWorkspace === targetWorkspace) {
                    currentCtxId = ctxId;
                }
                return ctxId;
            })
            .finally(() => {
                if (contextPromise === promise) {
                    contextPromise = undefined;
                }
            });
        contextPromise = promise;
        return await promise;
    };

    return {
        get ctxId() {
            return currentCtxId;
        },
        ...(options.defaultInstance === undefined
            ? {}
            : { defaultInstance: options.defaultInstance }),
        remoteManagement: options.remoteManagement,
        upstreamUrl: "custom-client",
        get workspace() {
            return currentWorkspace;
        },
        ensureContext,
        async rebindWorkspace(nextWorkspace, signal) {
            if (nextWorkspace === currentWorkspace) return currentWorkspace;
            const nextCtxId = await openContextForWorkspace(
                nextWorkspace,
                signal,
            );
            signal?.throwIfAborted();
            currentWorkspace = nextWorkspace;
            currentCtxId = nextCtxId;
            contextPromise = undefined;
            return currentWorkspace;
        },
        async listUpstreamTools(signal) {
            const upstream = await options.client.listTools(signal);
            return upstream.map((tool) => ({
                ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
                name: tool.name,
            }));
        },
        async callTool({ args, signal, toolName }) {
            const invoke = async (
                ctxId: string,
            ): Promise<UpstreamMcpCallResult> =>
                await options.client.callTool(
                    toolName,
                    { ...args, ctxId },
                    signal,
                );
            const ctxId = await ensureContext(signal);
            try {
                return await invoke(ctxId);
            } catch (error) {
                if (
                    !isRecoverableClientContextError(
                        error,
                        args.instance !== undefined,
                    )
                ) {
                    throw error;
                }
                currentCtxId = undefined;
                const renewedCtxId = await ensureContext(signal);
                return await invoke(renewedCtxId);
            }
        },
        async close() {},
    };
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

function isRecoverableClientContextError(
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

function toDownstreamContentBlock(block: {
    readonly [key: string]: unknown;
    readonly text?: string;
    readonly type: string;
}) {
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
