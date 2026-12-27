import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    composePromptPreviewParts,
    discoverWorkspaceInstructions,
    formatWorkspaceInstructionsSection,
} from "@portable-devshell/harness-driver-core";
import { DEFAULT_NATIVE_SYSTEM_PROMPT } from "@portable-devshell/harness-driver-native";
import { fail, type OrchestratorRuntime } from "./Queues.js";
import type { WorkspaceAccessService } from "./WorkspaceAccessService.js";
export function buildBoundChannelSummary(
    rt: OrchestratorRuntime,
    threadId: string,
): string | undefined {
    const bindings = rt.store.listChannelBindings({ threadId });
    return bindings.length
        ? bindings
              .map((b) => {
                  const bot = rt.store.getBotConfig(b.channelId);
                  return `- ${b.label ?? bot?.name ?? b.channelId} (${bot?.kind ?? "channel"}, bindingId=${b.id}, channelId=${b.channelId}${b.targetChatId ? ` chat=${b.targetChatId}` : ""}; inbound=${b.inboundEnabled ? "on" : "off"}, outbound=${b.outboundEnabled ? "on" : "off"}, replyMode=${b.replyMode})`;
              })
              .join("\n")
        : undefined;
}
export async function getPromptPreview(
    rt: OrchestratorRuntime,
    ws: WorkspaceAccessService,
    input: { driverInstanceId: string; projectId?: string },
): Promise<C.PromptPreviewResponse> {
    const drvCfg = rt.store.getDriverConfig(input.driverInstanceId);
    if (!drvCfg) fail("driver.not_found", `Driver instance "${input.driverInstanceId}" not found.`);
    const gs = rt.store.getGlobalSettings();
    const project = input.projectId ? rt.store.getProject(input.projectId) : undefined;
    const target: C.TargetSpec = project?.target ?? { instance: "local", path: process.cwd() };
    const loc = await ws.resolveInstanceLocality(target.instance);
    const executionMode: C.ExecutionMode =
        project?.defaultExecutionMode ?? drvCfg.defaultExecutionMode ?? gs.defaultExecutionMode;
    const availableRemoteInstances = await ws.resolveRemoteInstances(
        executionMode,
        loc,
        loc.resolvedName,
        target.instance,
        project?.allowedInstances,
    );
    const workspaceDocs =
        loc.isLocalHost && project?.target.path
            ? await discoverWorkspaceInstructions(project.target.path)
            : [];
    const discoveredSkills =
        loc.isLocalHost && project?.target.path
            ? (
                  await rt.skillScanner
                      .scan([project.target.path])
                      .catch(() => [] as C.SlashCommandDescriptor[])
              ).filter((s) => s.scope === "repo" || s.scope === "project")
            : [];
    const mode: "full" | "append" = drvCfg.driver === "native" ? "full" : "append";
    const customBase = drvCfg.promptConfig?.basePrompt?.trim();
    const preview = composePromptPreviewParts(
        compactObj({
            executionMode,
            exposureMode:
                gs.toolDiscoveryMode === "eager" ? ("eager" as const) : ("deferred-proxy" as const),
            target,
            driverKind: drvCfg.driver,
            attachedEnvironments: project?.attachedEnvironments,
            availableRemoteInstances,
            enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
            strictKeepWebSearch: gs.strictKeepWebSearch,
            baseContent: mode === "full" ? customBase || DEFAULT_NATIVE_SYSTEM_PROMPT : undefined,
            baseLabel:
                mode === "full"
                    ? customBase
                        ? "Base System Prompt (Custom)"
                        : "Base System Prompt (Built-in)"
                    : undefined,
            globalPrompt: gs.globalPrompt,
            driverPromptAppendix: drvCfg.promptConfig?.appendix,
            promptSections: drvCfg.promptConfig?.sections,
            projectInstructions: project?.instructions,
            workspaceContent: formatWorkspaceInstructionsSection(workspaceDocs),
            skillsContent: discoveredSkills.length
                ? `## Available Workspace Skills\n${discoveredSkills.map((s) => (s.description ? `- \`$${s.name}\`: ${s.description}` : `- \`$${s.name}\``)).join("\n")}`
                : undefined,
            memorySnippets: [
                ...(project
                    ? rt.store.searchMemories({
                          scope: "project",
                          projectId: project.id,
                          limit: 10,
                      })
                    : []),
                ...rt.store.searchMemories({ scope: "global", limit: 5 }),
            ],
        }),
    );
    return {
        driverId: drvCfg.id,
        driverKind: drvCfg.driver,
        mode,
        parts: preview.parts,
        combined: preview.combined,
        totalChars: preview.totalChars,
        totalEstimatedTokens: preview.totalEstimatedTokens,
        workspaceFiles: workspaceDocs.map(({ filename, chars, preview: p }) => ({
            filename,
            chars,
            preview: p,
        })),
    };
}
