import { isAbsolute, resolve } from "node:path";

import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import {
    downgradeAuditDatabase,
    downgradeMessageDatabase,
    inspectStorageDatabase,
} from "./StorageDowngrade.js";

const NATIVE = ["native"] as const;

export const storageCapability = defineCapabilityObject({
    cli: {
        summary: "Inspect and non-destructively downgrade portable-devshell databases",
        title: "Storage",
    },
    id: "storage",
    methods: [
        {
            audiences: NATIVE,
            cli: { positionals: ["database"] },
            input: strictObj({ database: nonEmpty }),
            name: "inspect",
            summary: "Inspect a portable-devshell database schema kind and version.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            cli: { positionals: ["kind", "source"] },
            input: strictObj({
                instance: optStr,
                kind: Type.String({ enum: ["audit", "message"] }),
                output: nonEmpty,
                source: nonEmpty,
                to: Type.Integer({ minimum: 0 }),
            }),
            mutating: true,
            name: "downgrade",
            summary: "Non-destructively downgrade an audit or message database to an older schema.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Inspect and non-destructively downgrade portable-devshell databases.",
});

export const storageCapabilityDescriptor = storageCapability.descriptor;

export function createStorageCapabilityBinding(): CodeObjectBinding {
    return storageCapability.bind({
        downgrade: (args, ctx) => {
            assertOwner(ctx, "downgrade");
            const source = resolveLocalPath(String(args.source), ctx.workingDirectory);
            const output = resolveLocalPath(String(args.output), ctx.workingDirectory);
            const toVersion = Number(args.to);
            return (args.kind === "audit"
                ? downgradeAuditDatabase({ output, signal: ctx.signal, source, toVersion })
                : downgradeMessageDatabase({
                      ...(typeof args.instance === "string" ? { instance: args.instance } : {}),
                      output,
                      signal: ctx.signal,
                      source,
                      toVersion,
                  })) as unknown as ExtensionJsonValue;
        },
        inspect: (args, ctx) => {
            assertOwner(ctx, "inspect");
            return inspectStorageDatabase(
                resolveLocalPath(String(args.database), ctx.workingDirectory),
            ) as unknown as ExtensionJsonValue;
        },
    });
}

function assertOwner(ctx: CodeObjectInvocationContext, method: string): void {
    ctx.signal.throwIfAborted();
    if (ctx.audience === "native" && ctx.localOwner) return;
    throw new ExtensionError({
        code: "control.ownerAccessDenied",
        message: `Method "storage.${method}" requires Owner authority.`,
        retryable: false,
    });
}

function resolveLocalPath(path: string, workingDirectory: string | undefined): string {
    if (isAbsolute(path)) return resolve(path);
    if (workingDirectory === undefined)
        throw new TypeError("Relative storage paths require the local CLI working directory.");
    return resolve(workingDirectory, path);
}
