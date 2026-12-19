import { tokenizer, tokTypes } from "acorn";
import type { CodeLogEntry, CodeLogLevel, JsonValue } from "@portable-devshell/shared";
import { controlErrorCodes, createRemoteError } from "@portable-devshell/shared";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from "quickjs-emscripten";

import type { QuickJsEngineLimits } from "../Api.js";
import { buildBootstrapScript } from "../model/Bridge.js";
import {
    CODE_EVAL_DEFAULT_TIMEOUT_MS,
    CODE_EVAL_MAX_TIMEOUT_MS,
    resolveCodeEvalTimeoutMs,
} from "../Timeout.js";
import { AsyncScheduler } from "./AsyncScheduler.js";
import { QuickJsModuleCache, type QuickJsModuleLease } from "./ModuleCache.js";
import { installHostPrimitives, type QuickJsHostBridge } from "./HostPrimitives.js";
import { formatQuickJsError, serializeFinalValue } from "./ValueCodec.js";

export type { QuickJsHostBridge } from "./HostPrimitives.js";

export const DEFAULT_QUICKJS_SYNC_CPU_MS = 5_000;

export const DEFAULT_QUICKJS_LIMITS: QuickJsEngineLimits = Object.freeze({
    defaultTimeoutMs: CODE_EVAL_DEFAULT_TIMEOUT_MS,
    maxConcurrentCalls: 16,
    maxLogBytes: 256 * 1024,
    maxMemoryBytes: 64 * 1024 * 1024,
    maxQueuedCalls: 128,
    maxStackBytes: 512 * 1024,
    maxSyncCpuMs: DEFAULT_QUICKJS_SYNC_CPU_MS,
    maxTimeoutMs: CODE_EVAL_MAX_TIMEOUT_MS,
    maxValueBytes: 256 * 1024,
});

export interface QuickJsEvalInput {
    readonly bridge: QuickJsHostBridge;
    readonly filename?: string;
    readonly limits?: Partial<QuickJsEngineLimits>;
    readonly onClose?: () => Promise<void>;
    readonly onLog?: (entry: CodeLogEntry) => void;
    readonly signal?: AbortSignal;
    readonly source: string;
    readonly timeoutDetails?: () => Record<string, JsonValue> | undefined;
    readonly timeoutMs?: number;
}

export interface QuickJsEvalOutput {
    readonly durationMs: number;
    readonly hasValue: boolean;
    readonly logs: readonly CodeLogEntry[];
    readonly toolCalls: number;
    readonly truncatedLogs: boolean;
    readonly truncatedValue: boolean;
    readonly value?: JsonValue;
}

const JS_EVAL_TYPE_GLOBAL = 0;
const JS_EVAL_FLAG_STRICT = 1 << 3;
const moduleCache = new QuickJsModuleCache();

export class QuickJsEngine {
    readonly #limits: QuickJsEngineLimits;

    constructor(limits: Partial<QuickJsEngineLimits> = {}) {
        this.#limits = Object.freeze({
            ...DEFAULT_QUICKJS_LIMITS,
            ...limits,
        });
    }

    get limits(): QuickJsEngineLimits {
        return this.#limits;
    }

    async evaluate(input: QuickJsEvalInput): Promise<QuickJsEvalOutput> {
        const startedAt = Date.now();
        const limits: QuickJsEngineLimits = {
            ...this.#limits,
            ...input.limits,
        };
        const timeoutMs = resolveCodeEvalTimeoutMs(input.timeoutMs, limits);
        const maxSyncCpuMs = Math.min(
            timeoutMs,
            limits.maxSyncCpuMs ?? DEFAULT_QUICKJS_SYNC_CPU_MS,
        );
        const filename = input.filename ?? "<eval>.js";

        const executionController = new AbortController();
        let timedOut = false;
        let syncCpuExceeded = false;
        let cancelled = false;
        let syncSliceDeadlineMs = Number.POSITIVE_INFINITY;
        const runSyncSlice = <T>(work: () => T): T => {
            const previous = syncSliceDeadlineMs;
            const nextDeadline = Math.min(deadlineMs, Date.now() + maxSyncCpuMs);
            syncSliceDeadlineMs = Math.min(previous, nextDeadline);
            try {
                return work();
            } finally {
                syncSliceDeadlineMs = previous;
            }
        };
        let interrupt!: () => void;
        const interrupted = new Promise<void>((resolve) => {
            interrupt = resolve;
        });
        const onOuterAbort = () => {
            interrupt();
            cancelled = true;
            executionController.abort(
                input.signal?.reason ?? new Error("Code execution was cancelled."),
            );
        };
        if (input.signal?.aborted === true) {
            throw cancelledError();
        }
        input.signal?.addEventListener("abort", onOuterAbort, { once: true });

        const deadlineMs = Date.now() + timeoutMs;
        const timer = setTimeout(() => {
            interrupt();
            timedOut = true;
            executionController.abort(new Error(`Code execution timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();

        let lease: QuickJsModuleLease | undefined;
        let runtimeForCleanup: QuickJSRuntime | undefined;
        let contextForCleanup: QuickJSContext | undefined;
        let serializeHandle: QuickJSHandle | undefined;
        let jsonParseHandle: QuickJSHandle | undefined;
        let scheduler: AsyncScheduler | undefined;
        const logs: CodeLogEntry[] = [];
        let logBytes = 2; // JSON array brackets
        let truncatedLogs = false;

        const emitLog = (level: CodeLogLevel, text: string) => {
            if (truncatedLogs) return;
            const entry: CodeLogEntry = { level, text, timestampMs: Date.now() };
            const bytes = Buffer.byteLength(JSON.stringify(entry)) + (logs.length === 0 ? 0 : 1);
            if (logBytes + bytes > limits.maxLogBytes) {
                truncatedLogs = true;
                return;
            }
            logBytes += bytes;
            logs.push(entry);
            input.onLog?.(entry);
        };

        const evalFailedError = (message: string) =>
            createRemoteError({
                code: controlErrorCodes.codeEvalFailed,
                details: buildErrorDetails(logs, input.timeoutDetails?.()),
                message,
                retryable: false,
            });
        const buildTimeoutError = () => {
            const limit = syncCpuExceeded ? maxSyncCpuMs : timeoutMs;
            const details = buildErrorDetails(logs, input.timeoutDetails?.());
            return createRemoteError({
                code: controlErrorCodes.codeEvalTimeout,
                ...(details === undefined ? {} : { details }),
                message: syncCpuExceeded
                    ? `Code execution exceeded synchronous CPU limit (${limit}ms).`
                    : `Code execution timed out after ${limit}ms.`,
                retryable: false,
            });
        };

        const checkExecution = () => {
            if (timedOut || syncCpuExceeded || Date.now() >= deadlineMs) throw buildTimeoutError();
            if (cancelled) throw cancelledError();
        };
        try {
            lease = await moduleCache.acquire();
            const runtime = (runtimeForCleanup = lease.module.newRuntime());
            runtime.setMemoryLimit(limits.maxMemoryBytes);
            runtime.setMaxStackSize(limits.maxStackBytes);
            runtime.setInterruptHandler(() => {
                const now = Date.now();
                if (now >= deadlineMs) {
                    timedOut = true;
                    return true;
                }
                if (now >= syncSliceDeadlineMs) {
                    syncCpuExceeded = true;
                    return true;
                }
                return timedOut || syncCpuExceeded || cancelled;
            });
            const vm = (contextForCleanup = runtime.newContext());
            const jsonGlobal = vm.getProp(vm.global, "JSON");
            try {
                jsonParseHandle = vm.getProp(jsonGlobal, "parse");
            } finally {
                jsonGlobal.dispose();
            }

            scheduler = new AsyncScheduler({
                jsonParseHandle,
                limits,
                runSyncSlice,
                runtime,
                signal: executionController.signal,
                vm,
            });

            installHostPrimitives(vm, {
                bridge: input.bridge,
                emitLog,
                limits,
                scheduler,
                signal: executionController.signal,
            });

            const bootstrap = buildBootstrapScript(input.bridge.catalog);
            const bootResult = runSyncSlice(() =>
                vm.evalCode(
                    bootstrap,
                    "<devshell-bootstrap>.js",
                    JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
                ),
            );
            if (bootResult.error !== undefined) {
                const detail = formatQuickJsError(vm, bootResult.error);
                bootResult.error.dispose();
                throw new Error(`DevShell runtime bootstrap failed: ${detail}`);
            }
            const serializer = (serializeHandle = bootResult.value);
            const dump = (handle: QuickJSHandle) =>
                runSyncSlice(() => {
                    if (vm.typeof(handle) === "undefined") return undefined;
                    const result = vm.callFunction(serializer, vm.undefined, handle);
                    if (result.error !== undefined) {
                        try {
                            const message = formatQuickJsError(vm, result.error);
                            checkExecution();
                            throw evalFailedError(message);
                        } finally {
                            result.error.dispose();
                        }
                    }
                    try {
                        return vm.getString(result.value);
                    } finally {
                        result.value.dispose();
                    }
                });
            const evaluated = runSyncSlice(() => evaluateUserSource(vm, input.source, filename));
            if (evaluated.error !== undefined) {
                const err = evaluated.error;
                const message = runSyncSlice(() => formatQuickJsError(vm, err));
                err.dispose();
                checkExecution();
                throw evalFailedError(message);
            }

            let promiseHandle = evaluated.value;
            let unwrapValueProp = evaluated.unwrapValueProp;
            try {
                while (true) {
                    scheduler.drainPendingJobs();
                    checkExecution();

                    const state = vm.getPromiseState(promiseHandle);
                    if (state.type === "fulfilled") {
                        let nextPromise: QuickJSHandle | undefined;
                        let raw: string | undefined;
                        try {
                            if (unwrapValueProp) {
                                const prop = runSyncSlice(() => vm.getProp(state.value, "value"));
                                const inner = vm.getPromiseState(prop);
                                if (
                                    inner.type === "pending" ||
                                    inner.type === "rejected" ||
                                    !("notAPromise" in inner && inner.notAPromise === true)
                                ) {
                                    if (inner.type === "fulfilled" && inner.value.alive) {
                                        inner.value.dispose();
                                    } else if (inner.type === "rejected" && inner.error.alive) {
                                        inner.error.dispose();
                                    }
                                    nextPromise = prop;
                                } else {
                                    try {
                                        raw = dump(prop);
                                    } finally {
                                        if (prop.alive) prop.dispose();
                                    }
                                }
                            } else {
                                raw = dump(state.value);
                            }
                        } finally {
                            if (state.value.alive) state.value.dispose();
                        }

                        if (nextPromise !== undefined) {
                            if (promiseHandle.alive) promiseHandle.dispose();
                            promiseHandle = nextPromise;
                            unwrapValueProp = false;
                            continue;
                        }

                        checkExecution();
                        const serialized = serializeFinalValue(raw, limits.maxValueBytes);
                        return {
                            durationMs: Date.now() - startedAt,
                            hasValue: serialized.hasValue,
                            logs,
                            toolCalls: scheduler.toolCalls,
                            truncatedLogs,
                            truncatedValue: serialized.truncated,
                            ...(serialized.hasValue ? { value: serialized.value } : {}),
                        };
                    }
                    if (state.type === "rejected") {
                        let message: string;
                        try {
                            message = runSyncSlice(() => formatQuickJsError(vm, state.error));
                        } finally {
                            if (state.error.alive) state.error.dispose();
                        }
                        checkExecution();
                        throw evalFailedError(message);
                    }
                    if (!scheduler.hasPendingWork()) {
                        throw evalFailedError(
                            "Script returned an unresolved Promise with no pending host operations.",
                        );
                    }
                    await scheduler.waitForEvent();
                }
            } finally {
                if (promiseHandle.alive) promiseHandle.dispose();
            }
        } finally {
            if (!executionController.signal.aborted) {
                executionController.abort(new Error("Code execution finished."));
            }
            let clean = false;
            try {
                try {
                    scheduler?.dispose();
                } finally {
                    try {
                        if (serializeHandle?.alive) serializeHandle.dispose();
                        if (jsonParseHandle?.alive) jsonParseHandle.dispose();
                    } finally {
                        try {
                            contextForCleanup?.dispose();
                        } finally {
                            runtimeForCleanup?.dispose();
                        }
                    }
                }
                clean = true;
            } finally {
                try {
                    lease?.release(!clean);
                    // Stop waiting at the same deadline, even if an extension ignores cancellation.
                    timer.ref();
                    const cleanup = input.onClose?.();
                    if (cleanup !== undefined && !syncCpuExceeded) {
                        await Promise.race([cleanup, interrupted]);
                        checkExecution();
                    }
                } finally {
                    clearTimeout(timer);
                    input.signal?.removeEventListener("abort", onOuterAbort);
                }
            }
        }
    }
}

function buildErrorDetails(
    logs: readonly CodeLogEntry[],
    extra?: Record<string, JsonValue>,
): Record<string, JsonValue> | undefined {
    const details: Record<string, JsonValue> = {
        ...(extra ?? {}),
    };
    if (logs.length > 0) {
        details.logs = logs.slice(-20) as unknown as JsonValue;
    }
    return Object.keys(details).length === 0 ? undefined : details;
}

function cancelledError(): Error {
    return createRemoteError({
        code: controlErrorCodes.codeEvalCancelled,
        message: "Code execution was cancelled.",
        retryable: false,
    });
}

const JS_EVAL_FLAG_COMPILE_ONLY = 1 << 5;
const JS_EVAL_FLAG_ASYNC = 1 << 7;

function objectExpressionSource(source: string): string {
    if (!source.includes(";") || !source.includes("{")) return source;
    const tokens = tokenizer(source, { ecmaVersion: "latest", allowAwaitOutsideFunction: true });
    try {
        if (tokens.getToken().type !== tokTypes.braceL) return source;
        let end = 0;
        for (const token of tokens) {
            if (token.type !== tokTypes.semi) end = token.type === tokTypes.braceR ? token.end : 0;
        }
        return end === 0 ? source : source.slice(0, end);
    } catch (error) {
        if (error instanceof SyntaxError) return source;
        throw error;
    }
}

function evaluateUserSource(
    vm: QuickJSContext,
    source: string,
    filename: string,
):
    | { error: QuickJSHandle; unwrapValueProp?: undefined; value?: undefined }
    | { error?: undefined; unwrapValueProp: boolean; value: QuickJSHandle } {
    if (source.trim().length === 0) {
        const empty = vm.evalCode(
            "Promise.resolve(undefined)",
            filename,
            JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
        );
        return empty.error !== undefined
            ? { error: empty.error }
            : { unwrapValueProp: false, value: empty.value };
    }
    const asyncFlags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT | JS_EVAL_FLAG_ASYNC;
    for (const candidate of [`(${objectExpressionSource(source)}\n)`, source]) {
        const check = vm.evalCode(candidate, filename, asyncFlags | JS_EVAL_FLAG_COMPILE_ONLY);
        if (check.error === undefined) {
            check.value.dispose();
            const evaluated = vm.evalCode(candidate, filename, asyncFlags);
            return evaluated.error !== undefined
                ? { error: evaluated.error }
                : { unwrapValueProp: true, value: evaluated.value };
        }
        check.error.dispose();
    }
    const evaluated = vm.evalCode(
        `(async () => {\n${source}\n})()`,
        filename,
        JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
    );
    return evaluated.error !== undefined
        ? { error: evaluated.error }
        : { unwrapValueProp: false, value: evaluated.value };
}
