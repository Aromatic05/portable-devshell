import { Input } from "@portable-devshell/shared";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    pages,
    type TuiPageBinding,
    type TuiPageRequest,
    type TuiPageSnapshot,
} from "@portable-devshell/extension/tui";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const tuiPagesSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateTuiPageBinding(binding, context);
        return Object.freeze({ kind: "page" });
    },
    id: pages.id,
    async invokeBinding(
        binding: unknown,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
        context: ExtensionPointSandboxInvocationContext,
    ): Promise<unknown> {
        validateTuiPageBinding(binding, context);
        const value = Input.record(input, "TUI page invocation");
        const request = readRequest(value.request);
        const invocation = Input.record(
            value.context,
            "TUI page invocation context",
        );
        return await (binding as TuiPageBinding)(request, {
            localOwner: Input.boolean(invocation.localOwner, "localOwner"),
            requestId: Input.string(invocation.requestId, "requestId"),
            signal,
        });
    },
});

export function createTuiPageSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): TuiPageBinding {
    const value = Input.record(
        descriptor,
        `Extension ${context.extensionId} tui.pages/${context.id} sandbox descriptor`,
    );
    if (
        value.kind !== "page" ||
        Object.keys(value).some((key) => key !== "kind")
    ) {
        throw new TypeError(
            `Extension ${context.extensionId} tui.pages/${context.id} sandbox descriptor is invalid.`,
        );
    }
    return async (request, invocation) =>
        (await bridge.invokeBinding(
            pages.id,
            context.id,
            {
                context: {
                    localOwner: invocation.localOwner,
                    requestId: invocation.requestId,
                },
                request: request as unknown as ExtensionJsonValue,
            },
            {
                scope: {
                    localOwner: invocation.localOwner,
                    requestId: invocation.requestId,
                },
                signal: invocation.signal,
                timeoutLabel: "TUI page invocation",
            },
        )) as TuiPageSnapshot;
}

export function validateTuiPageBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is TuiPageBinding {
    if (typeof binding !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} tui.pages/${context.id} binding must be a function.`,
        );
    }
}

function readRequest(value: ExtensionJsonValue | undefined): TuiPageRequest {
    const record = Input.record(value, "TUI page request");
    if (
        record.kind === "read" &&
        Object.keys(record).every((key) => key === "kind")
    )
        return { kind: "read" };
    if (record.kind === "action") {
        const allowed = new Set(["actionId", "itemId", "kind"]);
        if (Object.keys(record).some((key) => !allowed.has(key)))
            throw new TypeError(
                "TUI page action request contains unknown fields.",
            );
        return {
            actionId: Input.string(record.actionId, "actionId"),
            ...(record.itemId === undefined
                ? {}
                : { itemId: Input.string(record.itemId, "itemId") }),
            kind: "action",
        };
    }
    throw new TypeError("TUI page request kind is invalid.");
}

