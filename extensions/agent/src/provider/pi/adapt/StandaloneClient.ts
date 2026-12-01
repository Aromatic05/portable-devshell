import {
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    projectAgentModelTools,
    selectDefaultInstanceName,
} from "@portable-devshell/shared";

import {
    openControlWorkerSession,
    parseAgentTarget,
} from "../../shared/ControlWorkerSession.js";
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

export function createStandaloneDevshellPiExtension(
    options: StandaloneDevshellPiOptions = {},
): (pi: ExtensionAPI) => Promise<void> {
    return async (pi) => {
        const session = await openStandaloneDevshellPiToolSession(options);
        const sdkEntrypoint = (options.environment ?? process.env)[
            PI_SDK_ENTRYPOINT_ENV
        ];
        if (sdkEntrypoint === undefined) {
            throw new Error(
                "Pi SDK entrypoint is not configured by the DevShell launcher.",
            );
        }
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
        ...(context.model === undefined ? {} : { model: context.model }),
        running,
        ...(typeof context.thinkingLevel === "string"
            ? { thinkingLevel: context.thinkingLevel }
            : {}),
    };
}

export async function openStandaloneDevshellPiToolSession(
    options: StandaloneDevshellPiOptions = {},
): Promise<DevshellPiToolSession> {
    const environment = options.environment ?? process.env;
    const requested = resolveStandaloneTarget(options);
    const codeMode = options.codeMode ?? isAgentCodeModeEnabled(environment);
    const desiredRemote =
        options.remoteManagement ?? isAgentRemoteEnabled(environment);

    const controlSession = await openControlWorkerSession({
        autoStartControl: options.autoStartControl !== false,
        ...(options.controlCommand === undefined
            ? {}
            : { controlCommand: options.controlCommand }),
        controlUrl: "",
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        environment,
        ...(requested.instance === undefined
            ? {}
            : { instance: requested.instance }),
        remoteManagement: desiredRemote,
        workspace: requested.workspace,
    });

    try {
        await controlSession.autoSession.ensureContext().catch(() => undefined);
        const remoteManagement = controlSession.remoteManagement;
        const tools = controlSession.tools.map((tool) => ({
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
            description: tool.description,
            inputSchema: tool.inputSchema,
            name: tool.name,
        }));
        return {
            capabilities: {
                codeMode,
                remoteManagement,
                taskHandles: true,
            },
            skillPolicy: {
                ...(controlSession.allowedExtensions === undefined
                    ? {}
                    : {
                          allowedExtensions: [
                              ...controlSession.allowedExtensions,
                          ],
                      }),
                remoteAccess: remoteManagement,
            },
            target: {
                ...(controlSession.homeDirectory === undefined
                    ? {}
                    : { homeDirectory: controlSession.homeDirectory }),
                instance: controlSession.instance,
                workspace: controlSession.workspace,
            },
            modelTools: projectAgentModelTools(tools, {
                codeMode,
                remoteManagement,
                taskHandles: true,
            }),
            tools,
            async listControlSkills() {
                const result = await controlSession.cliCommands.command(
                    "skill",
                    ["list"],
                );
                const value = asRecord(
                    result.kind === "json" ? result.value : undefined,
                );
                const rawSkills = Array.isArray(value?.skills)
                    ? value.skills
                    : [];
                return rawSkills.flatMap((entry) => {
                    const record = asRecord(entry);
                    if (
                        record === undefined ||
                        typeof record.name !== "string" ||
                        record.name.length === 0
                    ) {
                        return [];
                    }
                    return [
                        {
                            name: record.name,
                            ...(typeof record.source === "string"
                                ? { source: record.source }
                                : {}),
                        },
                    ];
                });
            },
            async loadControlSkill(name) {
                const result = await controlSession.cliCommands.command(
                    "skill",
                    ["load", name],
                );
                const value = asRecord(
                    result.kind === "json" ? result.value : undefined,
                );
                if (
                    value === undefined ||
                    typeof value.name !== "string" ||
                    value.name.length === 0 ||
                    typeof value.content !== "string"
                ) {
                    return undefined;
                }
                return { content: value.content, name: value.name };
            },
            async callTool(toolName, input, operationId, signal, onProgress) {
                const result = await controlSession.autoSession.execute(
                    toolName,
                    input,
                    async ({
                        ctxId,
                        instance: targetInstance,
                        isRemote,
                        payload,
                        workspace,
                    }) => {
                        const targetTool = isRemote
                            ? controlSession.tool(targetInstance)
                            : controlSession.primaryTool;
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
            close: async () => await controlSession.close(),
        };
    } catch (error) {
        await controlSession.close().catch(() => undefined);
        throw error;
    }
}

export function parseStandaloneDevshellPiTarget(
    value: string,
): DevshellPiTarget {
    return parseAgentTarget(value, "DEVSHELL_AGENT_TARGET");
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
