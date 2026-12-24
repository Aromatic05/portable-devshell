import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    defineCapabilityObject,
    nonEmpty,
    optStr,
    strictObj,
    type CapabilityMethodSpec,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type { AgentHostRecord } from "./host/AgentHost.js";
import type { AgentProviderManagementRecord } from "./provider/AgentProviderManager.js";
import { AGENT_WEB_RELATIVE_PATH } from "./AgentRuntime.js";

export interface AgentCapabilityRuntimePort {
    abort(value: ExtensionJsonValue | undefined): Promise<void>;
    followUp(value: ExtensionJsonValue | undefined): Promise<void>;
    get(agentId: string): AgentHostRecord | undefined;
    list(): AgentHostRecord[];
    prompt(value: ExtensionJsonValue | undefined): Promise<void>;
    reload(value: ExtensionJsonValue | undefined): Promise<void>;
    start(
        value: ExtensionJsonValue | undefined,
        options?: { ctxId?: string },
    ): Promise<AgentHostRecord>;
    steer(value: ExtensionJsonValue | undefined): Promise<void>;
    stop(value: ExtensionJsonValue | undefined): Promise<AgentHostRecord>;
    waitForIdle(value: ExtensionJsonValue | undefined): Promise<void>;
    webUpstream?(): Promise<unknown>;
}

export interface AgentProviderCommandPort {
    disable(id: string): Promise<AgentProviderManagementRecord>;
    enable(id: string): Promise<AgentProviderManagementRecord>;
    getDefault(): Promise<string | undefined>;
    install(id: string): Promise<AgentProviderManagementRecord>;
    list(): Promise<AgentProviderManagementRecord[]>;
    remove(id: string): Promise<{ id: string; removed: true }>;
    setDefault(id: string): Promise<string>;
    update(id: string): Promise<AgentProviderManagementRecord>;
}

const agentIdInput = strictObj({ agentId: nonEmpty });
const messageInput = strictObj({ agentId: nonEmpty, message: nonEmpty });
const providerIdInput = strictObj({ id: nonEmpty });

const ownerProviderMethod = (
    name: string,
    alias: string,
    summary: string,
): CapabilityMethodSpec => ({
    audiences: ["native"],
    cli: { aliases: [`provider ${alias}`], positionals: ["id"] },
    input: providerIdInput,
    mutating: true,
    name,
    summary,
    visibility: "owner",
});

export const agentCapability = defineCapabilityObject({
    cli: {
        fallbackMethod: "start",
        summary: "Run and manage Agent providers and sessions",
        title: "Agent",
    },
    id: "agent",
    methods: [
        {
            cli: { positionals: ["target"] },
            input: strictObj({ provider: optStr, target: optStr }),
            mutating: true,
            name: "start",
            summary:
                "Start an Agent session on a target instance/workspace (or current model Context).",
        },
        {
            name: "list",
            summary: "List active Agent sessions.",
        },
        {
            cli: { aliases: ["provider", "provider list"] },
            name: "providerList",
            summary: "List Agent providers and their installation state.",
        },
        {
            cli: { positionals: ["agentId"] },
            input: agentIdInput,
            name: "show",
            summary: "Show details for an active Agent session.",
        },
        {
            cli: { positionals: ["agentId", "message"], variadicPositional: true },
            input: messageInput,
            mutating: true,
            name: "send",
            summary: "Send a prompt message to an active Agent session.",
        },
        {
            cli: { positionals: ["agentId", "message"], variadicPositional: true },
            input: messageInput,
            mutating: true,
            name: "steer",
            summary: "Steer an active Agent session with a high-priority message.",
        },
        {
            cli: {
                aliases: ["follow-up"],
                positionals: ["agentId", "message"],
                variadicPositional: true,
            },
            input: messageInput,
            mutating: true,
            name: "followUp",
            summary: "Queue a follow-up message for an active Agent session.",
        },
        {
            cli: { positionals: ["agentId"] },
            input: agentIdInput,
            name: "wait",
            summary: "Wait for an active Agent session to become idle.",
        },
        {
            cli: { positionals: ["agentId"] },
            input: agentIdInput,
            mutating: true,
            name: "abort",
            summary: "Abort the current turn of an active Agent session.",
        },
        {
            cli: { positionals: ["agentId"] },
            input: agentIdInput,
            mutating: true,
            name: "reload",
            summary: "Reload an active Agent session.",
        },
        {
            cli: { positionals: ["agentId"] },
            input: agentIdInput,
            mutating: true,
            name: "stop",
            summary: "Stop an active Agent session.",
        },
        {
            audiences: ["native"],
            name: "web",
            summary: "Check Agent Web UI availability.",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["provider default"], positionals: ["id"] },
            input: strictObj({ id: optStr }),
            mutating: true,
            name: "providerDefault",
            summary: "Get or set the default Agent provider.",
        },
        ownerProviderMethod(
            "providerInstall",
            "install",
            "Install an Agent provider (local owner only).",
        ),
        ownerProviderMethod(
            "providerUpdate",
            "update",
            "Update an installed Agent provider (local owner only).",
        ),
        ownerProviderMethod(
            "providerEnable",
            "enable",
            "Enable an Agent provider (local owner only).",
        ),
        ownerProviderMethod(
            "providerDisable",
            "disable",
            "Disable an Agent provider (local owner only).",
        ),
        ownerProviderMethod(
            "providerRemove",
            "remove",
            "Remove an Agent provider (local owner only).",
        ),
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Run and manage Agent providers and sessions.",
});

export const agentCapabilityDescriptor = agentCapability.descriptor;

export function createAgentCapabilityBinding(
    runtime: AgentCapabilityRuntimePort,
    providers: AgentProviderCommandPort,
): CodeObjectBinding {
    const deliverMessage = async (
        kind: "prompt" | "steer" | "followUp",
        args: Record<string, ExtensionJsonValue>,
        ctx: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue> => {
        ctx.signal.throwIfAborted();
        assertNativeOwner(ctx, `agent.${kind}`);
        const agentId = requireTrimmed(args.agentId, "agent id is required");
        if (ctx.audience === "model") requireScoped(runtime, agentId, ctx);
        const message = requireTrimmed(args.message, "Agent message must not be empty.");
        await runtime[kind]({ agentId, message });
        return { accepted: true, agentId, webPath: AGENT_WEB_RELATIVE_PATH };
    };

    const controlAgent = async (
        kind: "abort" | "reload",
        args: Record<string, ExtensionJsonValue>,
        ctx: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue> => {
        ctx.signal.throwIfAborted();
        assertNativeOwner(ctx, `agent.${kind}`);
        const agentId = requireTrimmed(args.agentId, "agent id is required");
        if (ctx.audience === "model") requireScoped(runtime, agentId, ctx);
        await runtime[kind]({ agentId });
        return { accepted: true, agentId, webPath: AGENT_WEB_RELATIVE_PATH };
    };

    const mutateProvider = async (
        op: "install" | "update" | "enable" | "disable",
        args: Record<string, ExtensionJsonValue>,
        ctx: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue> => {
        ctx.signal.throwIfAborted();
        requireNativeLocalOwner(ctx);
        return providerRecordToJson(
            await providers[op](requireTrimmed(args.id, "provider id is required")),
        );
    };

    return agentCapability.bind({
        abort: (args, ctx) => controlAgent("abort", args, ctx),
        followUp: (args, ctx) => deliverMessage("followUp", args, ctx),
        list: (_args, ctx) => {
            ctx.signal.throwIfAborted();
            const records = runtime.list();
            return (
                ctx.audience === "model" ? records.filter((r) => inScope(r, ctx)) : records
            ).map(recordToJson);
        },
        providerDefault: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireNative(ctx);
            if (args.id === undefined) return { provider: (await providers.getDefault()) ?? null };
            requireNativeLocalOwner(ctx);
            return {
                provider: await providers.setDefault(
                    requireTrimmed(args.id, "provider id is required"),
                ),
            };
        },
        providerDisable: (args, ctx) => mutateProvider("disable", args, ctx),
        providerEnable: (args, ctx) => mutateProvider("enable", args, ctx),
        providerInstall: (args, ctx) => mutateProvider("install", args, ctx),
        providerList: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            return (await providers.list()).map(providerRecordToJson);
        },
        providerRemove: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireNativeLocalOwner(ctx);
            return await providers.remove(requireTrimmed(args.id, "provider id is required"));
        },
        providerUpdate: (args, ctx) => mutateProvider("update", args, ctx),
        reload: (args, ctx) => controlAgent("reload", args, ctx),
        send: (args, ctx) => deliverMessage("prompt", args, ctx),
        show: (args, ctx) => {
            ctx.signal.throwIfAborted();
            const agentId = requireTrimmed(args.agentId, "agent id is required");
            if (ctx.audience === "model") return withWeb(requireScoped(runtime, agentId, ctx));
            const record = runtime.get(agentId);
            return record === undefined ? null : withWeb(record);
        },
        start: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, "agent.start");
            const provider =
                args.provider === undefined
                    ? undefined
                    : requireTrimmed(args.provider, "agent --provider requires <id>");
            if (ctx.audience === "model") {
                if (args.target !== undefined) {
                    throw new TypeError(
                        "Model agent start does not accept an explicit target; it is scoped to the current model Context.",
                    );
                }
                if (!ctx.instance || !ctx.workspace) {
                    throw new Error("Model agent start requires an active Instance and Workspace.");
                }
                const record = await runtime.start(
                    {
                        ...(provider === undefined ? {} : { provider }),
                        target: `${ctx.instance}:${ctx.workspace}`,
                    },
                    ctx.ctxId === undefined ? undefined : { ctxId: ctx.ctxId },
                );
                if (!inScope(record, ctx)) {
                    await runtime.stop({ agentId: record.agentId }).catch(() => undefined);
                    throw new Error(
                        "Agent runtime returned a target outside the authoritative model Context.",
                    );
                }
                return withWeb(record);
            }
            const target = requireTrimmed(args.target, "agent requires <instance:/workspace>");
            return withWeb(
                await runtime.start({ ...(provider === undefined ? {} : { provider }), target }),
            );
        },
        steer: (args, ctx) => deliverMessage("steer", args, ctx),
        stop: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, "agent.stop");
            const agentId = requireTrimmed(args.agentId, "agent id is required");
            if (ctx.audience === "model") requireScoped(runtime, agentId, ctx);
            return recordToJson(await runtime.stop({ agentId }));
        },
        wait: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, "agent.wait");
            const agentId = requireTrimmed(args.agentId, "agent id is required");
            if (ctx.audience === "model") requireScoped(runtime, agentId, ctx);
            await runtime.waitForIdle({ agentId });
            return { agentId, idle: true, webPath: AGENT_WEB_RELATIVE_PATH };
        },
        web: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            requireNative(ctx);
            assertNativeOwner(ctx, "agent.web");
            return {
                available: (await runtime.webUpstream?.()) !== undefined,
                webPath: AGENT_WEB_RELATIVE_PATH,
            };
        },
    });
}

function inScope(record: AgentHostRecord, ctx: CodeObjectInvocationContext): boolean {
    return record.target.instance === ctx.instance && record.target.workspace === ctx.workspace;
}

function requireScoped(
    runtime: AgentCapabilityRuntimePort,
    agentId: string,
    ctx: CodeObjectInvocationContext,
): AgentHostRecord {
    const record = runtime.get(agentId);
    if (record === undefined || !inScope(record, ctx)) {
        throw new Error(`Agent ${agentId} is unavailable in the current model Context.`);
    }
    return record;
}

function requireNative(ctx: CodeObjectInvocationContext): void {
    if (ctx.audience !== "native") {
        throw new TypeError("This Agent operation is only available on the native CLI.");
    }
}

function assertNativeOwner(ctx: CodeObjectInvocationContext, label: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `${label} requires native local owner authority.`,
            retryable: false,
        });
    }
}

function requireNativeLocalOwner(ctx: CodeObjectInvocationContext): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: "Agent provider mutations are restricted to the native local owner CLI.",
            retryable: false,
        });
    }
}

function requireTrimmed(value: ExtensionJsonValue | undefined, message: string): string {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    throw new TypeError(message);
}

function withWeb(record: AgentHostRecord): ExtensionJsonValue {
    return {
        ...(recordToJson(record) as Record<string, ExtensionJsonValue>),
        webPath: AGENT_WEB_RELATIVE_PATH,
    };
}

function recordToJson(record: AgentHostRecord): ExtensionJsonValue {
    return {
        agentId: record.agentId,
        provider: record.provider,
        providerVersion: record.providerVersion,
        state: record.state,
        target: {
            instance: record.target.instance,
            workspace: record.target.workspace,
        },
    };
}

function providerRecordToJson(record: AgentProviderManagementRecord): ExtensionJsonValue {
    return {
        enabled: record.enabled,
        ...(record.error === undefined ? {} : { error: record.error }),
        id: record.id,
        ...(record.installedVersion === undefined
            ? {}
            : { installedVersion: record.installedVersion }),
        ...(record.name === undefined ? {} : { name: record.name }),
        state: record.state,
        ...(record.version === undefined ? {} : { version: record.version }),
    };
}
