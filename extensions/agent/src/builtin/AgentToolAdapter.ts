import type {
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";

import type { AgentToolSession } from "./provider/AgentToolSession.js";
import {
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    projectAgentModelTools,
} from "./provider/AgentToolProjection.js";
import {
    parseAgentWorkerTarget,
    type AgentWorkerTarget,
} from "./worker/AgentWorkerTarget.js";

export async function openAgentToolSession(
    context: ExtensionContext,
    target: AgentWorkerTarget,
    ctxId?: string,
): Promise<AgentToolSession> {
    const workers = context.capabilities.workerDelegate;
    if (workers === undefined)
        throw new Error(
            "Agent Extension requires the workerDelegate capability.",
        );
    const worker = await workers.openSession({
        ...(ctxId === undefined ? {} : { ctxId }),
        instance: target.instance,
        workspace: target.workspace,
    });
    return adaptWorkerSession(worker);
}

function adaptWorkerSession(worker: ExtensionWorkerSession): AgentToolSession {
    const tools = worker.listTools().map((tool) => {
        const meta = (tool as { _meta?: ExtensionJsonValue })._meta;
        return {
            ...(meta === undefined ? {} : { _meta: meta }),
            description: tool.description,
            inputSchema: tool.inputSchema,
            name: tool.name,
        };
    });
    const parsedTarget = parseAgentWorkerTarget(
        `${worker.instance}:${worker.workspace}`,
    );
    const homeDirectory = worker.environment?.homeDirectory;
    const codeMode = isAgentCodeModeEnabled();
    const remoteManagement =
        isAgentRemoteEnabled() && worker.remoteAccess !== false;
    return {
        capabilities: {
            codeMode,
            remoteManagement,
            taskHandles: true,
        },
        closed: worker.closed,
        skillPolicy: {
            ...(worker.modelExtensions === undefined
                ? {}
                : { allowedExtensions: [...worker.modelExtensions] }),
            remoteAccess: remoteManagement,
        },
        target: {
            ...parsedTarget,
            ...(typeof homeDirectory === "string" && homeDirectory.length > 0
                ? { homeDirectory }
                : {}),
        },
        modelTools: projectAgentModelTools(tools, {
            codeMode,
            remoteManagement,
            taskHandles: true,
        }),
        tools,
        callTool: async (toolName, input, operationId, signal, onProgress) =>
            await worker.callTool(toolName, input, {
                onProgress,
                operationId,
                signal,
            }),
        close: async () => await worker.close(),
    };
}
