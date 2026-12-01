import { randomUUID } from "node:crypto";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ComputerRuntime } from "./Computer.js";

export interface ComputerHandleScope {
    readonly display?: string;
    readonly instance: string;
    readonly windowId?: string;
}

const VALID_METHODS = new Set([
    "doctor",
    "displays",
    "windows",
    "focus",
    "observe",
    "act",
    "click",
    "drag",
    "scroll",
    "type",
    "key",
    "waitFor",
    "screenshot",
    "clipboard",
    "status",
]);

const VALID_HANDLE_METHODS = new Set([
    "focus",
    "observe",
    "act",
    "click",
    "drag",
    "scroll",
    "type",
    "key",
    "waitFor",
    "screenshot",
]);

function asRecord(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError("Computer method input must be an object.");
    }
    return value as Record<string, ExtensionJsonValue>;
}

function requireInstance(context: CodeObjectInvocationContext): string {
    if (typeof context.instance !== "string" || context.instance.length === 0) {
        throw new Error("Computer code object requires a bound instance.");
    }
    return context.instance;
}

function parseHandleTarget(
    target: ExtensionJsonValue,
    instance: string,
): ComputerHandleScope {
    if (target === undefined || target === null) {
        return { instance };
    }
    if (typeof target === "string") {
        return target.length > 0 ? { instance, windowId: target } : { instance };
    }
    if (typeof target === "object" && !Array.isArray(target)) {
        const rec = target as Record<string, ExtensionJsonValue>;
        const windowId =
            typeof rec.windowId === "string" && rec.windowId.length > 0
                ? rec.windowId
                : undefined;
        const display =
            typeof rec.display === "string" && rec.display.length > 0
                ? rec.display
                : undefined;
        return {
            ...(display === undefined ? {} : { display }),
            instance,
            ...(windowId === undefined ? {} : { windowId }),
        };
    }
    throw new TypeError(
        "devshell.computer(target) accepts a windowId string or { windowId?: string, display?: string }.",
    );
}

export function createComputerCodeObject(runtime: ComputerRuntime): CodeObjectBinding {
    const handles = new Map<string, ComputerHandleScope>();

    return Object.freeze({
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            if (!VALID_METHODS.has(method)) {
                throw new TypeError(`Unknown computer method: ${method}`);
            }
            const instance = requireInstance(context);
            return await runtime.invoke(instance, method, asRecord(input), {
                actor: context.audience === "model" ? "model" : "cli",
                signal: context.signal,
                ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
            });
        },
        openHandle: (
            target: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): string => {
            context.signal.throwIfAborted();
            const instance = requireInstance(context);
            const scope = parseHandleTarget(target, instance);
            const handleId = `computer_${randomUUID()}`;
            handles.set(handleId, scope);
            return handleId;
        },
        invokeHandle: async (
            handleId: string,
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            if (!VALID_HANDLE_METHODS.has(method)) {
                throw new TypeError(`Unknown computer handle method: ${method}`);
            }
            const scope = handles.get(handleId);
            if (scope === undefined) {
                throw new Error(`Computer handle ${handleId} is not open.`);
            }
            const args: Record<string, ExtensionJsonValue> = {
                ...(scope.display === undefined ? {} : { display: scope.display }),
                ...(scope.windowId === undefined ? {} : { windowId: scope.windowId }),
                ...asRecord(input),
            };
            return await runtime.invoke(scope.instance, method, args, {
                actor: context.audience === "model" ? "model" : "cli",
                signal: context.signal,
                ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
            });
        },
        closeHandle: (handleId: string): void => {
            handles.delete(handleId);
        },
    });
}
