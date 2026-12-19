import { inspect } from "node:util";
import { controlErrorCodes, createRemoteError, type JsonValue } from "@portable-devshell/shared";
import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten";

export const CODE_EVAL_MIN_TIMEOUT_MS = 1;
export const CODE_EVAL_DEFAULT_TIMEOUT_MS = 120_000;
export const CODE_EVAL_MAX_TIMEOUT_MS = 600_000;

export function parseCodeEvalTimeoutMs(
    value: JsonValue | undefined,
    options: {
        readonly allowNull?: boolean;
        readonly label: string;
        readonly maxTimeoutMs?: number;
    },
): number | undefined {
    if (value === undefined || (options.allowNull === true && value === null)) {
        return undefined;
    }
    const maxTimeoutMs = options.maxTimeoutMs ?? CODE_EVAL_MAX_TIMEOUT_MS;
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < CODE_EVAL_MIN_TIMEOUT_MS ||
        value > maxTimeoutMs
    ) {
        throw createRemoteError({
            code: controlErrorCodes.codeEvalInvalid,
            message: `${options.label} timeoutMs must be an integer between ${CODE_EVAL_MIN_TIMEOUT_MS} and ${maxTimeoutMs}.`,
            retryable: false,
        });
    }
    return value;
}

export function resolveCodeEvalTimeoutMs(
    requested: number | undefined,
    limits: { readonly defaultTimeoutMs: number; readonly maxTimeoutMs: number },
): number {
    if (requested === undefined) return limits.defaultTimeoutMs;
    if (!Number.isFinite(requested) || requested < CODE_EVAL_MIN_TIMEOUT_MS) {
        throw createRemoteError({
            code: controlErrorCodes.codeEvalInvalid,
            message: "timeoutMs must be a positive number.",
            retryable: false,
        });
    }
    return Math.min(Math.floor(requested), limits.maxTimeoutMs);
}

export function toQuickJsHandle(
    vm: QuickJSContext,
    jsonParseHandle: QuickJSHandle,
    value: JsonValue | undefined,
): QuickJSHandle {
    if (value === undefined) return vm.undefined;
    if (value === null) return vm.null;
    if (typeof value === "boolean") return value ? vm.true : vm.false;
    if (typeof value === "number") return vm.newNumber(value);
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

export function formatQuickJsError(vm: QuickJSContext, handle: QuickJSHandle): string {
    const dumped = vm.dump(handle);
    if (typeof dumped === "object" && dumped !== null) {
        const record = dumped as {
            message?: unknown;
            name?: unknown;
            stack?: unknown;
        };
        const name = typeof record.name === "string" ? record.name : "Error";
        const message = typeof record.message === "string" ? record.message : inspect(dumped);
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

interface ModuleGeneration {
    readonly ready: Promise<{ module: QuickJSWASMModule; initialBytes: number }>;
    borrowers: number;
    discard: boolean;
}

export interface QuickJsModuleLease {
    readonly module: QuickJSWASMModule;
    release(discard?: boolean): void;
}

async function createModule(): Promise<QuickJSWASMModule> {
    const { newQuickJSWASMModuleFromVariant } = await import("quickjs-emscripten");
    return await newQuickJSWASMModuleFromVariant(
        import("@jitl/quickjs-ng-wasmfile-release-sync") as never,
    );
}

/** Keep the normal warm module, but never cache a large WASM high-water mark
 * indefinitely. WebAssembly linear memory cannot shrink when a Runtime is freed.
 * All active evaluations share a generation until their last lease is released.
 */
export class QuickJsModuleCache {
    readonly #createModule: () => Promise<QuickJSWASMModule>;
    #current?: ModuleGeneration;

    constructor(factory: () => Promise<QuickJSWASMModule> = createModule) {
        this.#createModule = factory;
    }

    async acquire(): Promise<QuickJsModuleLease> {
        const generation = (this.#current ??= {
            ready: this.#createModule().then((module) => ({
                module,
                initialBytes: module.getWasmMemory().buffer.byteLength,
            })),
            borrowers: 0,
            discard: false,
        });
        generation.borrowers++;
        try {
            const { module, initialBytes } = await generation.ready;
            let released = false;
            return {
                module,
                release: (discard = false) => {
                    if (released) return;
                    released = true;
                    generation.borrowers--;
                    if (discard) {
                        generation.discard = true;
                        // Detach immediately so new evaluations do not share a
                        // generation whose cleanup failed; active borrowers keep
                        // their own module reference until they finish.
                        if (this.#current === generation) this.#current = undefined;
                        return;
                    }
                    if (generation.borrowers !== 0 || this.#current !== generation) return;
                    // Retain up to twice the initial linear-memory capacity so
                    // small growth does not turn every evaluation into a cold start.
                    if (
                        generation.discard ||
                        module.getWasmMemory().buffer.byteLength > 2 * initialBytes
                    )
                        this.#current = undefined;
                },
            };
        } catch (error) {
            generation.borrowers--;
            if (this.#current === generation) this.#current = undefined;
            throw error;
        }
    }
}
