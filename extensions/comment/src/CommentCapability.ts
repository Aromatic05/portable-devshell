import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type { MailingService } from "./mailing/Service.js";

const COMMENT_REPORT_MAX_TEXT_LENGTH = 4_000;
const PROGRESS_REPORT_DESCRIPTION =
    "Send a user-visible message without ending the turn or modifying Goal or Memory state. Reply to comments first. #push requires a reply within five tool calls. #stop disables tools until #resume. Otherwise report only meaningful new progress; never repeat reports.";

const targetInput = strictObj({ ctxId: optStr, instance: optStr, workspace: optStr });
const listInput = strictObj({ instance: optStr, workspace: optStr });
const bindInput = strictObj({ ctxId: optStr, instance: optStr, name: optStr, workspace: optStr });

export const memoryCapability = defineCapabilityObject({
    cli: {
        defaultMethod: "status",
        summary: "Bind a Context to a persistent Memory and its mailbox",
        title: "Memory",
    },
    id: "memory",
    methods: [
        {
            cli: { positionals: ["instance", "workspace", "ctxId"] },
            input: targetInput,
            name: "status",
            summary: "Show the current Memory binding.",
        },
        {
            cli: { positionals: ["instance", "workspace"] },
            input: listInput,
            name: "list",
            summary: "List existing Memories in the workspace.",
        },
        {
            cli: { positionals: ["instance", "workspace", "ctxId", "name"] },
            input: bindInput,
            mutating: true,
            name: "init",
            summary: "Create and bind a new Memory.",
        },
        {
            cli: { positionals: ["instance", "workspace", "ctxId", "name"] },
            input: bindInput,
            mutating: true,
            name: "inherit",
            summary: "Bind an existing Memory without copying it.",
        },
        {
            cli: { positionals: ["instance", "workspace", "ctxId"] },
            input: targetInput,
            mutating: true,
            name: "release",
            summary: "Unbind the current Memory without deleting any files.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Bind a Context to a persistent Memory and its mailbox.",
});

export const memoryCapabilityDescriptor = memoryCapability.descriptor;

export const progressCapability = defineCapabilityObject({
    id: "progress",
    methods: [
        {
            audiences: ["model"],
            cli: { hidden: true },
            input: strictObj({
                message: Type.String({
                    description: "User reply or meaningful progress update.",
                    maxLength: COMMENT_REPORT_MAX_TEXT_LENGTH,
                    minLength: 1,
                }),
            }),
            mcp: {
                activity: "observation",
                description: PROGRESS_REPORT_DESCRIPTION,
                destructiveHint: false,
                enabled: true,
                idempotentHint: false,
                openWorldHint: false,
                readOnlyHint: false,
                title: "Message user",
                toolName: "progress_report",
            },
            mutating: true,
            name: "report",
            output: strictObj({ reported: Type.Boolean() }),
            summary: "Send a user-visible message without ending the turn.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary: "Send user-visible progress updates without ending the turn.",
});

export const progressCapabilityDescriptor = progressCapability.descriptor;

export const messageCapability = defineCapabilityObject({
    id: "message",
    methods: [
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "listContextMessages",
            summary: "List queued context messages for an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            mutating: true,
            name: "queueContextMessage",
            summary: "Queue a context message for an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "listMessageEntries",
            summary: "List message history entries for an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "preferences",
            summary: "Read message preferences.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            mutating: true,
            name: "updatePreferences",
            summary: "Update message preferences.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "subscribe",
            summary: "Subscribe to live message events for an instance.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Message history, queued comments, preferences, and live event stream.",
});

export const messageCapabilityDescriptor = messageCapability.descriptor;

export function createMemoryCapabilityBinding(mailing: MailingService): CodeObjectBinding {
    return memoryCapability.bind({
        inherit: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const { identity, name } = resolveBind("inherit", args, ctx);
            return toJson(await mailing.inherit(identity, name));
        },
        init: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const { identity, name } = resolveBind("init", args, ctx);
            return toJson(await mailing.init(identity, name));
        },
        list: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            if (ctx.audience === "model") {
                if (args.instance !== undefined || args.workspace !== undefined) {
                    throw new TypeError("Usage: devshell memory list");
                }
                return toJson(await mailing.list(requireModelIdentity(ctx)));
            }
            requireNativeLocalOwner(ctx);
            const instance = trimmed(args.instance);
            const workspace = trimmed(args.workspace);
            if (!instance || !workspace)
                throw new TypeError("Usage: devshell memory list <instance> <workspace>");
            return toJson(await mailing.list({ instance, workspace }));
        },
        release: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            return toJson(await mailing.release(resolveContextTarget("release", args, ctx)));
        },
        status: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            return toJson(await mailing.status(resolveContextTarget("status", args, ctx)));
        },
    });
}

export function createProgressCapabilityBinding(
    source: { refresh(): Promise<void> },
    comment: {
        reportProgress(
            instance: string,
            ctxId: string,
            message: string,
            callId: string,
        ): Promise<void>;
    },
): CodeObjectBinding {
    return progressCapability.bind({
        report: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            await source.refresh();
            if (!ctx.ctxId) {
                throw new ExtensionError({
                    code: "mcp.contextInvalid",
                    message: "progress_report requires a validated ctxId.",
                    retryable: false,
                });
            }
            if (!ctx.instance) {
                throw new ExtensionError({
                    code: "control.invalidTarget",
                    message: "progress_report requires an instance.",
                    retryable: false,
                });
            }
            const message = trimmed(args.message);
            if (!message) {
                throw new ExtensionError({
                    code: "control.invalidTarget",
                    message: "progress_report message must be a non-empty string.",
                    retryable: false,
                });
            }
            if (message.length > COMMENT_REPORT_MAX_TEXT_LENGTH) {
                throw new ExtensionError({
                    code: "control.invalidTarget",
                    message: `progress_report message must be at most ${COMMENT_REPORT_MAX_TEXT_LENGTH} characters.`,
                    retryable: false,
                });
            }
            await comment.reportProgress(
                ctx.instance,
                ctx.ctxId,
                message,
                ctx.parentCallId ?? ctx.requestId,
            );
            return { reported: true };
        },
    });
}

function requireModelIdentity(ctx: CodeObjectInvocationContext): {
    ctxId: string;
    instance: string;
    workspace: string;
} {
    if (!ctx.ctxId) throw new Error("Memory requires an authenticated MCP Context");
    if (!ctx.instance || !ctx.workspace)
        throw new Error("Memory requires an active Instance and Workspace");
    return { ctxId: ctx.ctxId, instance: ctx.instance, workspace: ctx.workspace };
}

function requireNativeLocalOwner(ctx: CodeObjectInvocationContext): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: "Memory administration requires the local Control owner",
            retryable: false,
        });
    }
}

function resolveContextTarget(
    command: "status" | "release",
    args: Record<string, ExtensionJsonValue>,
    ctx: CodeObjectInvocationContext,
): { ctxId: string; instance: string; workspace: string } {
    if (ctx.audience === "model") {
        if (
            args.instance !== undefined ||
            args.workspace !== undefined ||
            args.ctxId !== undefined
        ) {
            throw new TypeError(`Usage: devshell memory ${command}`);
        }
        return requireModelIdentity(ctx);
    }
    requireNativeLocalOwner(ctx);
    const instance = trimmed(args.instance);
    const workspace = trimmed(args.workspace);
    const ctxId = trimmed(args.ctxId);
    if (!instance || !workspace || !ctxId) {
        throw new TypeError(`Usage: devshell memory ${command} <instance> <workspace> <ctxId>`);
    }
    return { ctxId, instance, workspace };
}

function resolveBind(
    command: "init" | "inherit",
    args: Record<string, ExtensionJsonValue>,
    ctx: CodeObjectInvocationContext,
): { identity: { ctxId: string; instance: string; workspace: string }; name: string } {
    if (ctx.audience === "model") {
        if (
            args.workspace !== undefined ||
            args.ctxId !== undefined ||
            (args.instance !== undefined && args.name !== undefined)
        ) {
            throw new TypeError(`Usage: devshell memory ${command} <name>`);
        }
        const name = trimmed(args.name ?? args.instance);
        if (!name) throw new TypeError(`Usage: devshell memory ${command} <name>`);
        return { identity: requireModelIdentity(ctx), name };
    }
    requireNativeLocalOwner(ctx);
    const instance = trimmed(args.instance);
    const workspace = trimmed(args.workspace);
    const ctxId = trimmed(args.ctxId);
    const name = trimmed(args.name);
    if (!instance || !workspace || !ctxId || !name) {
        throw new TypeError(
            `Usage: devshell memory ${command} <instance> <workspace> <ctxId> <name>`,
        );
    }
    return { identity: { ctxId, instance, workspace }, name };
}

function trimmed(value: ExtensionJsonValue | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    const t = value.trim();
    return t.length > 0 ? t : undefined;
}

const toJson = (value: unknown): ExtensionJsonValue => value as ExtensionJsonValue;
