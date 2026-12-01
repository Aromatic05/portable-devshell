import { spawn } from "node:child_process";

import {
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
    AutoContextSession,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    connectControlChannel,
    createConfigTransport,
    createContextTransport,
    createInstanceTransport,
    createProcessTransport,
    createServerTransport,
    createToolTransport,
    hasRemoteInstanceAccess,
    resolveAutoRemoteWorkspace,
    selectDefaultInstanceName,
    type ConfigTransport,
    type ContextTransport,
    type InstanceTransport,
    type ProcessTransport,
    type ServerTransport,
    type ToolTransport,
} from "@portable-devshell/shared";

import {
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    projectAgentModelTools,
} from "../../../builtin/provider/AgentToolProjection.js";
import type { DevshellPiToolSession } from "./Bridge.js";
import type { DevshellPiTarget } from "./Target.js";
import type { PiToolExposureSurface } from "./ToolExposure.js";
import { PiMainRuntime } from "../runtime/MainRuntime.js";
import { PI_SDK_ENTRYPOINT_ENV } from "../runtime/Provider.js";
import { PiSdkLoader, type PiModelLike } from "../runtime/Sdk.js";

export interface StandaloneDevshellPiOptions {
    autoStartControl?: boolean;
    codeMode?: boolean;
    controlCommand?: string;
    cwd?: string;
    environment?: NodeJS.ProcessEnv;
    remoteManagement?: boolean;
    target?: DevshellPiTarget | string;
}

interface StandaloneControlSession {
    config: ConfigTransport;
    context: ContextTransport;
    instance: InstanceTransport;
    service: ServerTransport;
    runtime(instance: string): ProcessTransport;
    tool(instance: string): ToolTransport;
    close(): void;
}

export function createStandaloneDevshellPiExtension(
    options: StandaloneDevshellPiOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
    return async (pi) => {
        const session = await openStandaloneDevshellPiToolSession(options);
        const sdkEntrypoint = (options.environment ?? process.env)[PI_SDK_ENTRYPOINT_ENV];
        if (sdkEntrypoint === undefined)
            throw new Error("Pi SDK entrypoint is not configured by the DevShell launcher.");
        const sdk = await new PiSdkLoader().load(sdkEntrypoint);
        const main = new PiMainRuntime({
            agentDir: sdk.getAgentDir(),
            gui: {
                attach: (child) => child.sessionId,
                detach() {},
            },
            localCwd: options.cwd ?? process.cwd(),
            modelRuntime: await sdk.ModelRuntime.create(),
            sdk,
            tools: session,
        });
        let mainState: {
            model?: PiModelLike;
            running: boolean;
            thinkingLevel?: string;
        } = { running: false };
        try {
            await main.extension()(pi);
            pi.on("session_start", () => {
                pi.setSessionName(
                    `/root/main · ${session.target.instance}:${session.target.workspace}`,
                );
                main.bindMain(
                    () => mainState,
                    createStandalonePiToolExposureSurface(pi),
                );
            });
            pi.on("before_agent_start", (_event, context) => {
                mainState = standaloneMainState(context, true);
            });
            pi.on("agent_settled", (_event, context) => {
                mainState = standaloneMainState(context, false);
            });
            pi.on("input", () => {
                main.notifyMainInput();
            });
            pi.on("session_shutdown", async () => {
                await main.close();
                await session.close();
            });
        } catch (error) {
            await main.close();
            await session.close();
            throw error;
        }
    };
}

export function createStandalonePiToolExposureSurface(
    pi: ExtensionAPI,
): PiToolExposureSurface {
    return {
        getActiveToolNames: () => pi.getActiveTools(),
        setActiveToolsByName: (toolNames) => pi.setActiveTools([...toolNames]),
    };
}

export async function standaloneDevshellPiExtension(
    pi: ExtensionAPI,
): Promise<void> {
    await createStandaloneDevshellPiExtension()(pi);
}

function standaloneMainState(
    context: ExtensionContext,
    running: boolean,
): {
    model?: PiModelLike;
    running: boolean;
    thinkingLevel?: string;
} {
    return {
        ...(context.model === undefined
            ? {}
            : { model: context.model }),
        running,
        ...(typeof context.thinkingLevel === "string"
            ? { thinkingLevel: context.thinkingLevel }
            : {}),
    };
}

export async function openStandaloneDevshellPiToolSession(
    options: StandaloneDevshellPiOptions = {},
): Promise<DevshellPiToolSession> {
    const control = await connectStandaloneControl(options);
    try {
        const environment = options.environment ?? process.env;
        const requested = resolveStandaloneTarget(options);
        const [instances, configView] = await Promise.all([
            control.instance.listInstances(),
            control.config.get().catch(() => undefined),
        ]);
        const instance =
            requested.instance ??
            selectDefaultLocalInstanceName(instances, configView?.instances);
        const selected = instances.find(
            (candidate) => candidate.name === instance,
        );
        if (selected === undefined)
            throw new Error(`Unknown devshell instance: ${instance}`);
        const entryConfig = configView?.instances.find(
            (candidate) => candidate.name === instance,
        );
        const aclAllowsRemote = hasRemoteInstanceAccess(
            entryConfig?.security.remote,
        );
        const runtime = control.runtime(instance);
        const tool = control.tool(instance);
        if (!selected.snapshot.ready)
            await (await runtime.start()).snapshot;
        const processEnvelope = await runtime.snapshot().catch(() => undefined);
        const homeDirectory = processEnvelope?.worker?.homeDirectory;
        const opened = await tool.openSession(requested.workspace);
        const tools = opened.tools.map((tool) => ({
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
            description: tool.description,
            inputSchema: tool.inputSchema,
            name: tool.name,
        }));
        const codeMode = options.codeMode ?? isAgentCodeModeEnabled(environment);
        const remoteManagement =
            (options.remoteManagement ?? isAgentRemoteEnabled(environment)) &&
            aclAllowsRemote;
        const autoSession = new AutoContextSession({
            ensureContext: async (signal) => {
                if (control.context.ensureAutoSession === undefined) {
                    return undefined;
                }
                const ensured = await control.context.ensureAutoSession(
                    {
                        autoRemote: remoteManagement,
                        instance,
                        workspace: opened.workspace,
                    },
                    signal,
                );
                return ensured.ctxId;
            },
            primaryInstance: instance,
            primaryWorkspace: opened.workspace,
            remoteEnabled: remoteManagement,
            resolveRemoteWorkspace: async (
                ctxId,
                entryInstance,
                targetInstance,
                signal,
            ) =>
                await resolveAutoRemoteWorkspace(
                    control.context,
                    ctxId,
                    entryInstance,
                    targetInstance,
                    signal,
                ),
        });
        await autoSession.ensureContext().catch(() => undefined);
        let closed = false;
        return {
            skillPolicy: {
                ...(entryConfig?.extensions.model === undefined
                    ? {}
                    : { allowedExtensions: [...entryConfig.extensions.model] }),
                remoteAccess: remoteManagement,
            },
            target: {
                ...(typeof homeDirectory === "string" && homeDirectory.length > 0
                    ? { homeDirectory }
                    : {}),
                instance,
                workspace: opened.workspace,
            },
            modelTools: projectAgentModelTools(tools, {
                codeMode,
                remoteManagement,
                taskHandles: true,
            }),
            tools,
            async callTool(toolName, input, operationId, signal, onProgress) {
                const result = await autoSession.execute(
                    toolName,
                    input,
                    async ({ ctxId, instance: targetInstance, isRemote, payload, workspace }) => {
                        const targetTool = isRemote
                            ? control.tool(targetInstance)
                            : tool;
                        return await targetTool.callStreaming(
                            toolName,
                            payload,
                            workspace,
                            {
                                ...(ctxId === undefined
                                    ? {}
                                    : { ctxId, source: "mcp" as const }),
                                onProgress,
                                operationId,
                                recording: "caller",
                                signal,
                            },
                        );
                    },
                    signal,
                );
                signal?.throwIfAborted();
                return result;
            },
            async close() {
                if (closed) return;
                closed = true;
                try {
                    await tool.closeSession();
                } finally {
                    control.close();
                }
            },
        };
    } catch (error) {
        control.close();
        throw error;
    }
}

export function parseStandaloneDevshellPiTarget(
    value: string,
): DevshellPiTarget {
    if (value.length === 0 || value.trim() !== value) {
        throw new TypeError(
            "DEVSHELL_AGENT_TARGET must not be empty or surrounded by whitespace.",
        );
    }
    const delimiter = value.indexOf(":");
    if (delimiter <= 0) {
        throw new TypeError(
            "DEVSHELL_AGENT_TARGET must use <instance>:<workspace>.",
        );
    }
    const instance = value.slice(0, delimiter);
    const workspace = value.slice(delimiter + 1);
    if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(instance) ||
        workspace.length === 0
    ) {
        throw new TypeError("DEVSHELL_AGENT_TARGET is invalid.");
    }
    return { instance, workspace };
}

async function connectStandaloneControl(
    options: StandaloneDevshellPiOptions,
): Promise<StandaloneControlSession> {
    let control = createStandaloneControl(options.environment);
    try {
        await negotiate(control.service);
    } catch (firstError) {
        control.close();
        if (
            options.autoStartControl === false ||
            !isControlUnavailable(firstError)
        )
            throw firstError;
        await startControl(options);
        control = createStandaloneControl(options.environment);
        await negotiate(control.service).catch((error) => {
            control.close();
            throw error;
        });
    }
    return control;
}

function createStandaloneControl(
    environment?: NodeJS.ProcessEnv,
): StandaloneControlSession {
    const endpoint = new Endpoint({
        connectChannel: async (signal) =>
            await connectControlChannel(
                {
                    controlUrl: "",
                    ...(environment?.XDG_RUNTIME_DIR === undefined
                        ? {}
                        : { xdgRuntimeDir: environment.XDG_RUNTIME_DIR }),
                },
                signal,
            ),
    });
    return {
        config: createConfigTransport(endpoint),
        context: createContextTransport(endpoint),
        instance: createInstanceTransport(endpoint),
        runtime: (instance) => createProcessTransport(endpoint, instance),
        service: createServerTransport(endpoint, { clientKind: "cli" }),
        tool: (instance) => createToolTransport(endpoint, instance),
        close: () => endpoint.close(),
    };
}

async function negotiate(service: ServerTransport): Promise<void> {
    const hello = await service.hello();
    if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
        throw new Error(
            `Incompatible devshell Control protocol version: ${hello.protocolVersion}.`,
        );
    }
}

function resolveStandaloneTarget(options: StandaloneDevshellPiOptions): {
    instance?: string;
    workspace: string;
} {
    const environment = options.environment ?? process.env;
    const configured = options.target ?? environment.DEVSHELL_AGENT_TARGET;
    if (configured !== undefined) {
        return typeof configured === "string"
            ? parseStandaloneDevshellPiTarget(configured)
            : { ...configured };
    }
    return {
        workspace:
            options.cwd ??
            environment.PORTABLE_DEVSHELL_PI_WORKSPACE ??
            process.cwd(),
    };
}

export function selectDefaultLocalInstanceName(
    instances: readonly {
        readonly enabled?: boolean;
        readonly name: string;
        readonly snapshot: { readonly ready: boolean };
    }[],
    configuredInstances?: readonly {
        readonly enabled: boolean;
        readonly name: string;
        readonly provider: string;
    }[],
): string {
    return selectDefaultInstanceName(instances, configuredInstances);
}

async function startControl(
    options: StandaloneDevshellPiOptions,
): Promise<void> {
    const environment = options.environment ?? process.env;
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
            else
                reject(
                    new Error(
                        `devshell start failed (${code ?? signal ?? "unknown"}).${output.trim().length === 0 ? "" : `\n${output.trim()}`}`,
                    ),
                );
        });
    });
}

function isControlUnavailable(error: unknown): boolean {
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
        if (code === "ENOENT" || code === "ECONNREFUSED") return true;
        current =
            "cause" in current
                ? (current as { cause?: unknown }).cause
                : undefined;
    }
    return false;
}

