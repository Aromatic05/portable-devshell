import { isAbsolute, resolve } from "node:path";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    type TSchema,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ToolCallStatus } from "@portable-devshell/extension/toolcall";

import type { RecallService } from "./RecallService.js";

const TOOL_CALL_STATUSES = [
    "queued",
    "running",
    "completed",
    "failed",
    "denied",
    "queueTimeout",
    "cancelled",
] as const;

const nonEmpty = Type.String({ minLength: 1 });
const optStr = Type.Optional(nonEmpty);
const optLimit = Type.Optional(Type.Integer({ maximum: 1_000, minimum: 1 }));
const optStatus = Type.Optional(Type.String({ enum: [...TOOL_CALL_STATUSES] }));
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });

export const recallCapability = defineCapabilityObject({
    cli: { summary: "Inspect workspace Contexts and tool-call history", title: "Recall" },
    id: "recall",
    methods: [
        {
            cli: { optionalInstance: true, positionals: ["workspace"] },
            example: 'await devshell.instance("local").recall.contexts({ workspace: "/repo" })',
            input: obj({ instance: optStr, limit: optLimit, workspace: optStr }),
            name: "contexts",
            summary: "List retained contexts for a workspace.",
        },
        {
            cli: {
                flagNames: { ctxId: "ctx", toolName: "tool" },
                optionalInstance: true,
                positionals: ["workspace"],
            },
            example:
                'await devshell.instance("local").recall.calls({ limit: 20, workspace: "/repo" })',
            input: obj({
                before: optStr,
                ctxId: optStr,
                full: Type.Optional(Type.Boolean()),
                instance: optStr,
                limit: optLimit,
                status: optStatus,
                toolName: optStr,
                workspace: optStr,
            }),
            name: "calls",
            summary: "Query retained ToolCall history records for a workspace.",
        },
    ],
    requiresWorkspace: true,
    scopeLevel: "instance",
    summary: "Inspect retained workspace Contexts and ToolCall audit history.",
});

export const recallCapabilityDescriptor = recallCapability.descriptor;

type Args = Record<string, ExtensionJsonValue>;
const asJson = <T>(value: T): ExtensionJsonValue => value as unknown as ExtensionJsonValue;

export function createRecallCapabilityBinding(service: RecallService): CodeObjectBinding {
    return recallCapability.bind({
        calls: async (args, ctx) => {
            const scope = resolveScope(args, ctx);
            const before = readOptStr(args.before);
            const ctxId = readOptStr(args.ctxId);
            const status = readOptStr(args.status) as ToolCallStatus | undefined;
            const toolName = readOptStr(args.toolName);
            return asJson(
                await service.calls({
                    ...scope,
                    ...(before === undefined ? {} : { before }),
                    ...(ctxId === undefined ? {} : { ctxId }),
                    ...(args.full === true ? { full: true } : {}),
                    ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                    ...(status === undefined ? {} : { status }),
                    ...(toolName === undefined ? {} : { toolName }),
                }),
            );
        },
        contexts: async (args, ctx) => {
            const result = await service.contexts(resolveScope(args, ctx));
            return asJson(
                typeof args.limit === "number"
                    ? { ...result, contexts: result.contexts.slice(0, args.limit) }
                    : result,
            );
        },
    });
}

function resolveScope(
    args: Args,
    ctx: CodeObjectInvocationContext,
): { readonly instance?: string; readonly workspace: string } {
    ctx.signal.throwIfAborted();
    if (ctx.audience === "model") {
        if (!ctx.workspace) throw new TypeError("recall requires an active workspace.");
        if (!ctx.instance) throw new TypeError("recall requires a bound instance.");
        return { instance: ctx.instance, workspace: ctx.workspace };
    }
    const workspace = resolveNativeWorkspace(
        readOptStr(args.workspace),
        ctx.workspace ?? ctx.workingDirectory,
    );
    const instance = readOptStr(args.instance) ?? readOptStr(ctx.instance);
    return { ...(instance === undefined ? {} : { instance }), workspace };
}

function resolveNativeWorkspace(requested: string | undefined, base: string | undefined): string {
    if (requested === undefined) {
        if (!base)
            throw new TypeError(
                "recall requires workspace (pass { workspace } or bind an active workspace).",
            );
        return resolve(base);
    }
    if (isAbsolute(requested)) return resolve(requested);
    if (!base) throw new TypeError("A relative recall workspace requires a working directory.");
    return resolve(base, requested);
}

const readOptStr = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
