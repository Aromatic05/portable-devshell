import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ToolCallStatus } from "@portable-devshell/extension/toolcall";

import type { RecallService } from "./RecallService.js";

export function createRecallCodeObject(
    service: RecallService,
): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const args = asRecord(input);
            const workspace =
                context.audience === "model"
                    ? context.workspace
                    : (optionalString(args, "workspace") ??
                          context.workspace ??
                          context.workingDirectory);
            if (workspace === undefined || workspace.length === 0) {
                throw new TypeError(
                    "recall requires workspace (pass { workspace } or bind an active workspace).",
                );
            }
            const instance =
                context.audience === "model"
                    ? context.instance
                    : (optionalString(args, "instance") ?? context.instance);
            switch (method) {
                case "contexts":
                    return (await service.contexts({
                        ...(instance === undefined ? {} : { instance }),
                        workspace,
                    })) as unknown as ExtensionJsonValue;
                case "calls":
                    return (await service.calls({
                        ...(optionalString(args, "ctxId") === undefined
                            ? {}
                            : { ctxId: optionalString(args, "ctxId") }),
                        ...(args.full === true ? { full: true } : {}),
                        ...(instance === undefined ? {} : { instance }),
                        ...(typeof args.limit === "number"
                            ? { limit: args.limit }
                            : {}),
                        ...(optionalString(args, "status") === undefined
                            ? {}
                            : {
                                  status: optionalString(
                                      args,
                                      "status",
                                  ) as ToolCallStatus,
                              }),
                        ...(optionalString(args, "toolName") === undefined
                            ? {}
                            : { toolName: optionalString(args, "toolName") }),
                        workspace,
                    })) as unknown as ExtensionJsonValue;
                default:
                    throw new TypeError(`Unknown recall method: ${method}`);
            }
        },
    };
}

function asRecord(value: ExtensionJsonValue): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function optionalString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string | undefined {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
