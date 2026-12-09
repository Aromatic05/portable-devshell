import { spawn } from "node:child_process";

import {
    AutoContextSession,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createCliCommandTransport,
    createConfigTransport,
    createContextTransport,
    createInstanceTransport,
    createProcessTransport,
    createServerTransport,
    createToolTransport,
    hasRemoteInstanceAccess,
    resolveAutoRemoteWorkspace,
    selectDefaultInstanceName,
    type AgentToolDefinitionLike,
    type CliCommandTransport,
    type ContextTransport,
    type ControlInstanceConfig,
    type ServerTransport,
    type ToolTransport,
} from "@portable-devshell/shared";

export interface ParsedAgentTarget {
    instance: string;
    workspace: string;
}

export interface OpenControlWorkerSessionOptions {
    /** Automatically invoke `devshell start` when the local Control socket is unavailable. */
    readonly autoStartControl?: boolean;
    /** Executable invoked when `autoStartControl` starts Control (default: `DEVSHELL_COMMAND` or `"devshell"`). */
    readonly controlCommand?: string;
    /** Remote Control bearer token (falls back to `DEVSHELL_CONTROL_TOKEN` / `PORTABLE_DEVSHELL_CONTROL_TOKEN`). */
    readonly controlToken?: string;
    /** Remote Control URL; pass `""` to force local IPC socket. */
    readonly controlUrl?: string;
    readonly cwd?: string;
    readonly environment?: NodeJS.ProcessEnv;
    /** Optional requested instance name; auto-selects default instance when omitted. */
    readonly instance?: string;
    /** Desired remote management enablement before entry `[security].remote` ACL filtering (default: `true`). */
    readonly remoteManagement?: boolean;
    /** Workspace directory to bind on the selected Worker instance. */
    readonly workspace: string;
}

export interface ControlWorkerSession {
    readonly allowedExtensions?: readonly string[];
    readonly autoSession: AutoContextSession;
    readonly cliCommands: CliCommandTransport;
    readonly context: ContextTransport;
    readonly entryConfig?: ControlInstanceConfig;
    readonly homeDirectory?: string;
    readonly instance: string;
    readonly primaryTool: ToolTransport;
    readonly remoteManagement: boolean;
    readonly tools: readonly AgentToolDefinitionLike[];
    readonly workspace: string;
    rebindWorkspace?(
        workspace: string,
        signal?: AbortSignal,
    ): Promise<string>;
    tool(instance: string): ToolTransport;
    close(): Promise<void>;
}

const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export function parseAgentTarget(
    value: string,
    label = "Target",
): ParsedAgentTarget {
    if (value.length === 0 || value.trim() !== value) {
        throw new TypeError(
            `${label} must not be empty or surrounded by whitespace.`,
        );
    }
    const delimiter = value.indexOf(":");
    if (delimiter <= 0) {
        throw new TypeError(`${label} must use <instance>:<workspace>.`);
    }
    const instance = value.slice(0, delimiter);
    const workspace = value.slice(delimiter + 1);
    if (!INSTANCE_NAME_PATTERN.test(instance) || workspace.length === 0) {
        throw new TypeError(`${label} is invalid: ${value}`);
    }
    return { instance, workspace };
}

export async function openControlWorkerSession(
    options: OpenControlWorkerSessionOptions,
): Promise<ControlWorkerSession> {
    const environment = options.environment ?? process.env;
    const endpoint = await connectAndNegotiateControl(options, environment);
    let closed = false;
    try {
        const [instances, configView] = await Promise.all([
            createInstanceTransport(endpoint).listInstances(),
            createConfigTransport(endpoint)
                .get()
                .catch(() => undefined),
        ]);
        const selectedInstance = selectDefaultInstanceName(
            instances,
            configView?.instances,
            options.instance,
        );
        const selected = instances.find(
            (candidate) => candidate.name === selectedInstance,
        );
        if (selected === undefined) {
            throw new Error(`Unknown devshell instance: ${selectedInstance}`);
        }
        const entryConfig = configView?.instances.find(
            (candidate) => candidate.name === selectedInstance,
        );
        const aclAllowsRemote = hasRemoteInstanceAccess(
            entryConfig?.security.remote,
        );
        const remoteManagement =
            (options.remoteManagement ?? true) && aclAllowsRemote;

        const runtime = createProcessTransport(endpoint, selectedInstance);
        if (!selected.snapshot.ready) {
            await (await runtime.start()).snapshot;
        }
        const processEnvelope = await runtime.snapshot().catch(() => undefined);
        const homeDirectory = processEnvelope?.worker?.homeDirectory;

        const primaryTool = createToolTransport(endpoint, selectedInstance);
        const opened = await primaryTool.openSession(options.workspace);
        const tools: AgentToolDefinitionLike[] = opened.tools.map((tool) => ({
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
            description: tool.description,
            inputSchema: tool.inputSchema,
            name: tool.name,
        }));
        const context = createContextTransport(endpoint);
        const cliCommands = createCliCommandTransport(endpoint);
        const createAutoSession = (boundWorkspace: string): AutoContextSession =>
            new AutoContextSession({
                ensureContext: async (signal) => {
                    if (context.ensureAutoSession === undefined) {
                        return undefined;
                    }
                    const ensured = await context.ensureAutoSession(
                        {
                            autoRemote: remoteManagement,
                            instance: selectedInstance,
                            workspace: boundWorkspace,
                        },
                        signal,
                    );
                    return ensured.ctxId;
                },
                primaryInstance: selectedInstance,
                primaryWorkspace: boundWorkspace,
                remoteEnabled: remoteManagement,
                resolveRemoteWorkspace: async (
                    ctxId,
                    entryInstance,
                    targetInstance,
                    signal,
                ) =>
                    await resolveAutoRemoteWorkspace(
                        context,
                        ctxId,
                        entryInstance,
                        targetInstance,
                        signal,
                    ),
            });
        let currentWorkspace = opened.workspace;
        let currentAutoSession = createAutoSession(currentWorkspace);
        let rebindChain: Promise<void> = Promise.resolve();

        return {
            ...(entryConfig?.extensions.model === undefined
                ? {}
                : { allowedExtensions: [...entryConfig.extensions.model] }),
            get autoSession() {
                return currentAutoSession;
            },
            cliCommands,
            context,
            ...(entryConfig === undefined ? {} : { entryConfig }),
            ...(typeof homeDirectory === "string" && homeDirectory.length > 0
                ? { homeDirectory }
                : {}),
            instance: selectedInstance,
            primaryTool,
            remoteManagement,
            tools,
            get workspace() {
                return currentWorkspace;
            },
            async rebindWorkspace(nextWorkspace, signal) {
                const run = rebindChain.then(async () => {
                    signal?.throwIfAborted();
                    if (nextWorkspace === currentWorkspace) {
                        return currentWorkspace;
                    }
                    const previousWorkspace = currentWorkspace;
                    const reopened = await primaryTool.openSession(nextWorkspace);
                    const nextAutoSession = createAutoSession(reopened.workspace);
                    try {
                        await nextAutoSession.ensureContext(signal);
                        signal?.throwIfAborted();
                    } catch (error) {
                        if (reopened.workspace !== previousWorkspace) {
                            await primaryTool
                                .openSession(previousWorkspace)
                                .catch(() => undefined);
                        }
                        throw error;
                    }
                    currentWorkspace = reopened.workspace;
                    currentAutoSession = nextAutoSession;
                    return currentWorkspace;
                });
                rebindChain = run.then(
                    () => undefined,
                    () => undefined,
                );
                return await run;
            },
            tool: (instanceName) => createToolTransport(endpoint, instanceName),
            async close() {
                if (closed) return;
                closed = true;
                try {
                    await primaryTool.closeSession();
                } finally {
                    endpoint.close();
                }
            },
        };
    } catch (error) {
        if (!closed) {
            closed = true;
            endpoint.close();
        }
        throw error;
    }
}

async function connectAndNegotiateControl(
    options: OpenControlWorkerSessionOptions,
    environment: NodeJS.ProcessEnv,
): Promise<Endpoint> {
    let endpoint = createControlEndpoint(options, environment);
    try {
        await negotiateControlProtocol(
            createServerTransport(endpoint, { clientKind: "cli" }),
        );
    } catch (firstError) {
        endpoint.close();
        if (
            options.autoStartControl !== true ||
            !isControlUnavailableError(firstError)
        ) {
            throw firstError;
        }
        await startLocalControl(options, environment);
        endpoint = createControlEndpoint(options, environment);
        await negotiateControlProtocol(
            createServerTransport(endpoint, { clientKind: "cli" }),
        ).catch((error) => {
            endpoint.close();
            throw error;
        });
    }
    return endpoint;
}

function createControlEndpoint(
    options: OpenControlWorkerSessionOptions,
    environment: NodeJS.ProcessEnv,
): Endpoint {
    const controlUrl =
        options.controlUrl !== undefined
            ? options.controlUrl
            : environment.DEVSHELL_CONTROL_URL;
    const controlToken =
        options.controlToken ?? environment.DEVSHELL_CONTROL_TOKEN;
    return new Endpoint({
        connectChannel: async (signal) =>
            await connectControlChannel(
                {
                    ...(controlToken === undefined ? {} : { controlToken }),
                    ...(controlUrl === undefined ? {} : { controlUrl }),
                    environment,
                    ...(environment.XDG_RUNTIME_DIR === undefined
                        ? {}
                        : { xdgRuntimeDir: environment.XDG_RUNTIME_DIR }),
                },
                signal,
            ),
    });
}

async function negotiateControlProtocol(
    service: ServerTransport,
): Promise<void> {
    const hello = await service.hello();
    if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
        throw new Error(
            `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
        );
    }
}

async function startLocalControl(
    options: OpenControlWorkerSessionOptions,
    environment: NodeJS.ProcessEnv,
): Promise<void> {
    const command =
        options.controlCommand ?? environment.DEVSHELL_COMMAND ?? "devshell";
    await new Promise<void>((resolve, reject) => {
        const child = spawn(command, ["start"], {
            cwd: options.cwd ?? process.cwd(),
            env: environment,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const append = (chunk: Buffer | string) => {
            output = `${output}${chunk.toString()}`.slice(-16_384);
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.once("error", reject);
        child.once("exit", (code, signal) => {
            if (code === 0) resolve();
            else {
                reject(
                    new Error(
                        `devshell start failed (${code ?? signal ?? "unknown"}).${output.trim().length === 0 ? "" : `\n${output.trim()}`}`,
                    ),
                );
            }
        });
    });
}

function isControlUnavailableError(error: unknown): boolean {
    let current: unknown = error;
    for (
        let depth = 0;
        depth < 5 && current !== undefined && current !== null;
        depth += 1
    ) {
        if (typeof current !== "object") break;
        const code =
            "code" in current
                ? String((current as { code?: unknown }).code)
                : undefined;
        if (
            code === "ENOENT" ||
            code === "ECONNREFUSED" ||
            code === "control.notRunning"
        ) {
            return true;
        }
        current =
            "cause" in current
                ? (current as { cause?: unknown }).cause
                : undefined;
    }
    return false;
}
