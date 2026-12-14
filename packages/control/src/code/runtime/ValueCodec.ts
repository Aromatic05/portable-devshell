import { inspect } from "node:util";

import type { JsonValue } from "@portable-devshell/shared";
import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten";

export function toQuickJsHandle(
    vm: QuickJSContext,
    jsonParseHandle: QuickJSHandle,
    value: JsonValue | undefined,
): QuickJSHandle {
    if (value === undefined) return vm.undefined;
    if (value === null) return vm.null;
    if (typeof value === "boolean") return value ? vm.true : vm.false;
    if (typeof value === "number") return vm.newNumber(value);
    if (typeof value === "string") return vm.newString(value);
    const json = JSON.stringify(value);
    const jsonHandle = vm.newString(json);
    try {
        const parsed = vm.callFunction(jsonParseHandle, vm.undefined, jsonHandle);
        if (parsed.error !== undefined) {
            const msg = formatQuickJsError(vm, parsed.error);
            parsed.error.dispose();
            throw new Error(`Failed to pass host value into QuickJS: ${msg}`);
        }
        return parsed.value;
    } finally {
        jsonHandle.dispose();
    }
}

export function serializeFinalValue(
    text: string | undefined,
    maxBytes: number,
): { hasValue: boolean; truncated: boolean; value?: JsonValue } {
    if (text === undefined) return { hasValue: false, truncated: false };
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength <= maxBytes) {
        return {
            hasValue: true,
            truncated: false,
            value: JSON.parse(text) as JsonValue,
        };
    }
    const value = { byteLength, maxBytes, preview: "", truncated: true };
    const available = maxBytes - Buffer.byteLength(JSON.stringify(value));
    if (available < 0) return { hasValue: false, truncated: true };
    // The preview is embedded as a JSON string, so quotes and backslashes cost extra.
    let end = 0;
    let bytes = 0;
    for (const char of text) {
        bytes += char === '"' || char === "\\" ? 2 : Buffer.byteLength(char);
        if (bytes > available) break;
        end += char.length;
    }
    value.preview = text.slice(0, end);
    return { hasValue: true, truncated: true, value };
}

export function formatQuickJsError(
    vm: QuickJSContext,
    handle: QuickJSHandle,
): string {
    const dumped = vm.dump(handle);
    if (typeof dumped === "object" && dumped !== null) {
        const record = dumped as {
            message?: unknown;
            name?: unknown;
            stack?: unknown;
        };
        const name = typeof record.name === "string" ? record.name : "Error";
        const message =
            typeof record.message === "string" ? record.message : inspect(dumped);
        const stack =
            typeof record.stack === "string" && record.stack.trim().length > 0
                ? `\n${record.stack.trim()}`
                : "";
        return `${name}: ${message}${stack}`;
    }
    return String(dumped);
}

export function toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
