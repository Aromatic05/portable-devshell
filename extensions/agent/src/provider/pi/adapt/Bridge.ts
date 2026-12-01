import type {
    BeforeAgentStartEvent,
    BeforeAgentStartEventResult,
    InputEvent,
    InputEventResult,
    SessionStartEvent,
    SessionShutdownEvent,
    ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import {
    AgentTaskHandleRegistry,
    modelToolsUseTaskHandles,
    type AgentModelToolDefinitionLike,
    type JsonValue,
} from "@portable-devshell/shared";

import { hasRemoteToolRouting } from "./FreeformTools.js";
import { attachStandaloneWorkspaceResources } from "./StandaloneResources.js";
import type { DevshellPiTarget } from "./Target.js";
import {
    createPiToolDefinition,
    type PiToolLike,
    type ProjectedStructuredToolError,
} from "./ToolInvocation.js";
import {
    loadDevshellPiWorkspaceResources,
    transformDevshellPiSkillInput,
    type DevshellPiContextFile,
    type DevshellPiControlSkillEntry,
    type DevshellPiLoadedControlSkill,
    type DevshellPiWorkspaceResources,
} from "./WorkspaceResources.js";

export type { PiToolLike };

export interface PiExtensionApiLike {
    on(
        event: "before_agent_start",
        handler: (
            event: BeforeAgentStartEvent,
        ) =>
            | BeforeAgentStartEventResult
            | Promise<BeforeAgentStartEventResult | void>
            | void,
    ): void;
    on(
        event: "input",
        handler: (
            event: InputEvent,
        ) => InputEventResult | Promise<InputEventResult | void> | void,
    ): void;
    on(
        event: "session_start",
        handler: (event: SessionStartEvent) => Promise<void> | void,
    ): void;
    on(
        event: "session_shutdown",
        handler: (event: SessionShutdownEvent) => Promise<void> | void,
    ): void;
    on(
        event: "tool_result",
        handler: (
            event: ToolResultEvent,
        ) =>
            | {
                  content?: ToolResultEvent["content"];
                  details?: unknown;
                  isError?: boolean;
              }
            | Promise<
                  | {
                        content?: ToolResultEvent["content"];
                        details?: unknown;
                        isError?: boolean;
                    }
                  | void
              >
            | void,
    ): void;
    getCommands(): Array<{
        name: string;
        source: "extension" | "prompt" | "skill";
        sourceInfo: { scope?: string };
    }>;
    registerCommand(
        name: string,
        options: {
            description?: string;
            handler: (args: string) => Promise<void>;
        },
    ): void;
    registerTool(tool: PiToolLike): void;
    sendUserMessage(
        content: string,
        options?: { expandPromptTemplates?: boolean },
    ): void;
}

export interface DevshellPiSkillPolicy {
    readonly allowedExtensions?: readonly string[];
    readonly remoteAccess?: boolean;
}

export interface DevshellPiToolCapabilities {
    readonly codeMode?: boolean;
    readonly remoteManagement?: boolean;
    readonly taskHandles?: boolean;
}

export interface DevshellPiToolSession {
    readonly capabilities?: DevshellPiToolCapabilities;
    readonly skillPolicy?: DevshellPiSkillPolicy;
    readonly target: DevshellPiTarget;
    readonly modelTools: readonly AgentModelToolDefinitionLike[];
    readonly tools: readonly DevshellPiToolDefinition[];
    listControlSkills?(): Promise<readonly DevshellPiControlSkillEntry[]>;
    loadControlSkill?(
        name: string,
    ): Promise<DevshellPiLoadedControlSkill | undefined>;
    callTool(
        toolName: string,
        input: JsonValue,
        operationId: string,
        signal?: AbortSignal,
        onProgress?: (progress: JsonValue) => void,
    ): Promise<JsonValue>;
    close(): Promise<void> | void;
}

export interface DevshellPiToolDefinition {
    description: string;
    inputSchema: JsonValue;
    name: string;
}

export interface DevshellPiExtensionAttachOptions {
    standaloneResources?: boolean;
}

export interface DevshellPiExtensionOptions {
    closeSessionOnShutdown?: boolean;
}

export interface DevshellPiWorkspaceBridge {
    close(): Promise<void>;
    extension(
        pi: PiExtensionApiLike,
        options?: DevshellPiExtensionAttachOptions,
    ): Promise<void>;
    loadContextFiles(): Promise<DevshellPiContextFile[]>;
    loadResources(): Promise<DevshellPiWorkspaceResources>;
    refreshResources(): Promise<DevshellPiWorkspaceResources>;
    setActiveSkillNames(names: ReadonlySet<string>): void;
}

export function createDevshellPiExtension(
    session: DevshellPiToolSession,
    options: DevshellPiExtensionOptions = {},
): (pi: PiExtensionApiLike) => Promise<void> {
    return async (pi) => {
        const bridge = createDevshellPiWorkspaceBridge(session);
        try {
            await bridge.extension(pi, { standaloneResources: true });
            if (options.closeSessionOnShutdown !== false) {
                pi.on("session_shutdown", bridge.close);
            }
        } catch (error) {
            await bridge.close();
            throw error;
        }
    };
}

export function createDevshellPiWorkspaceBridge(
    session: DevshellPiToolSession,
): DevshellPiWorkspaceBridge {
    let closed = false;
    const catalog = [...session.modelTools];
    const toolNames = new Set(session.tools.map((tool) => tool.name));
    const useTaskHandles =
        session.capabilities?.taskHandles ?? modelToolsUseTaskHandles(catalog);
    const taskHandles = useTaskHandles
        ? new AgentTaskHandleRegistry()
        : undefined;
    let resources: DevshellPiWorkspaceResources | undefined;
    let resourcesPromise: Promise<DevshellPiWorkspaceResources> | undefined;
    let resourceGeneration = 0;
    let activeSkillNames: ReadonlySet<string> | undefined;
    const structuredToolErrors = new Map<
        string,
        ProjectedStructuredToolError
    >();

    const fetchResources = async () => {
        const generation = ++resourceGeneration;
        const hasControlSkillHooks =
            session.listControlSkills !== undefined &&
            session.loadControlSkill !== undefined;
        const skillPolicy = {
            ...(session.skillPolicy?.allowedExtensions === undefined
                ? {}
                : { allowedExtensions: session.skillPolicy.allowedExtensions }),
            ...(hasControlSkillHooks
                ? {
                      controlSkills: {
                          listControlSkills: () =>
                              session.listControlSkills!(),
                          loadControlSkill: (name: string) =>
                              session.loadControlSkill!(name),
                      },
                  }
                : {}),
            remoteAccess:
                session.skillPolicy?.remoteAccess ??
                session.capabilities?.remoteManagement ??
                hasRemoteToolRouting(catalog),
        };
        const loaded = await loadDevshellPiWorkspaceResources(
            session.target,
            toolNames,
            async (toolName, input, operationId) =>
                await session.callTool(
                    toolName,
                    input,
                    `pi-resource-generation-${generation}-${operationId}`,
                ),
            skillPolicy,
        );
        if (resources === undefined) {
            resources = loaded;
        } else {
            resources.contextFiles = loaded.contextFiles;
            resources.prompts = loaded.prompts;
            resources.skills = loaded.skills;
        }
        return resources;
    };
    const loadResources = async () => {
        if (resources !== undefined) return resources;
        resourcesPromise ??= fetchResources();
        try {
            return await resourcesPromise;
        } finally {
            resourcesPromise = undefined;
        }
    };

    const close = async () => {
        if (closed) return;
        closed = true;
        structuredToolErrors.clear();
        taskHandles?.clear();
        await session.close();
    };

    return {
        close,
        extension: async (pi, attachOptions = {}) => {
            for (const definition of catalog) {
                pi.registerTool(
                    createPiToolDefinition(
                        definition,
                        session,
                        structuredToolErrors,
                        taskHandles,
                    ),
                );
            }
            pi.on("tool_result", (event) => {
                const projected = structuredToolErrors.get(event.toolCallId);
                if (projected === undefined) return;
                structuredToolErrors.delete(event.toolCallId);
                return {
                    content: projected.content,
                    details: projected.details,
                    isError: true,
                };
            });
            const loaded = await loadResources();
            if (attachOptions.standaloneResources === true) {
                attachStandaloneWorkspaceResources(
                    pi,
                    session.target,
                    loaded,
                    (names) => {
                        activeSkillNames = names;
                    },
                    catalog,
                );
            }
            pi.on("input", (event) => {
                const active = activeSkillNames;
                return transformDevshellPiSkillInput(
                    active === undefined
                        ? loaded.skills
                        : loaded.skills.filter((skill) =>
                              active.has(skill.resource.name),
                          ),
                    event,
                );
            });
        },
        loadContextFiles: async () => (await loadResources()).contextFiles,
        loadResources,
        refreshResources: fetchResources,
        setActiveSkillNames: (names) => {
            activeSkillNames = new Set(names);
        },
    };
}
