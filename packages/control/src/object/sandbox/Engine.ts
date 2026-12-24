import { tokenizer, tokTypes } from "acorn";
import {
    Errors,
    controlErrorCodes,
    createRemoteError,
    type CodeLogEntry,
    type CodeLogLevel,
    type JsonValue,
} from "@portable-devshell/shared";
import type {
    QuickJSContext,
    QuickJSDeferredPromise,
    QuickJSHandle,
    QuickJSRuntime,
} from "quickjs-emscripten";
import type { QuickJsEngineLimits } from "../Api.js";
import { buildBootstrapScript, type CodeBootstrapCatalog } from "./Bootstrap.js";
import {
    CODE_EVAL_DEFAULT_TIMEOUT_MS,
    CODE_EVAL_MAX_TIMEOUT_MS,
    QuickJsModuleCache,
    formatQuickJsError,
    resolveCodeEvalTimeoutMs,
    serializeFinalValue,
    toQuickJsHandle,
    type QuickJsModuleLease,
} from "./ModuleCache.js";

export interface QuickJsHostBridge {
    readonly catalog: CodeBootstrapCatalog;
    defaultWorkspace?(label: string): string | undefined;
    instanceObjects(label: string): CodeBootstrapCatalog["objects"];
    help(target?: string, filter?: string, label?: string, handleId?: string): string;
    invoke(request: {
        input: JsonValue;
        instance?: string;
        method: string;
        objectId: string;
        signal: AbortSignal;
        workspace?: string;
    }): Promise<JsonValue | undefined>;
    invokeHandle(request: {
        handleId: string;
        input: JsonValue;
        method: string;
        objectId: string;
        signal: AbortSignal;
    }): Promise<JsonValue | undefined>;
    openHandle(request: {
        instance?: string;
        objectId: string;
        signal: AbortSignal;
        target: JsonValue;
        workspace?: string;
    }): Promise<string>;
    ready(request: {
        instance?: string;
        signal: AbortSignal;
        workspace?: string;
    }): Promise<JsonValue>;
}

const DEFAULT_QUICKJS_SYNC_CPU_MS = 5_000;
const DEFAULT_QUICKJS_LIMITS: QuickJsEngineLimits = Object.freeze({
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

const JS_EVAL_TYPE_GLOBAL = 0;
const JS_EVAL_FLAG_STRICT = 1 << 3;
const JS_EVAL_FLAG_COMPILE_ONLY = 1 << 5;
const JS_EVAL_FLAG_ASYNC = 1 << 7;
const moduleCache = new QuickJsModuleCache();

class AsyncScheduler {
    readonly #deferreds = new Set<QuickJSDeferredPromise>();
    readonly #timers = new Set<ReturnType<typeof setTimeout>>();
    readonly #onAbort: () => void;
    readonly #queue: Array<() => void> = [];
    #disposed = false;
    #inFlight = 0;
    #waiter?: () => void;
    #toolCalls = 0;

    constructor(
        readonly opts: {
            readonly jsonParseHandle: QuickJSHandle;
            readonly limits: Pick<QuickJsEngineLimits, "maxConcurrentCalls" | "maxQueuedCalls">;
            readonly runSyncSlice: <T>(work: () => T) => T;
            readonly runtime: QuickJSRuntime;
            readonly signal: AbortSignal;
            readonly vm: QuickJSContext;
        },
    ) {
        this.#onAbort = () => this.#wake();
        opts.signal.addEventListener("abort", this.#onAbort, { once: true });
    }

    get toolCalls(): number {
        return this.#toolCalls;
    }

    hasPendingWork(): boolean {
        return this.#inFlight > 0 || this.#queue.length > 0 || this.#timers.size > 0;
    }

    trackTimer(timer: ReturnType<typeof setTimeout>, active: boolean): void {
        if (active) this.#timers.add(timer);
        else this.#timers.delete(timer);
    }

    drainPendingJobs(): void {
        this.opts.runSyncSlice(() => {
            while (true) {
                const pending = this.opts.runtime.executePendingJobs();
                if (pending.error !== undefined) {
                    pending.error.dispose();
                    return;
                }
                if (pending.value === 0) return;
            }
        });
    }

    waitForEvent(): Promise<void> {
        return this.opts.signal.aborted || this.#disposed
            ? Promise.resolve()
            : new Promise((resolve) => {
                  this.#waiter = resolve;
              });
    }

    bridgeAsync(
        operation: () => Promise<JsonValue | undefined>,
        countAsCall: boolean,
    ): QuickJSHandle {
        const { limits, signal, vm, jsonParseHandle, runSyncSlice } = this.opts;
        const maxPending = limits.maxConcurrentCalls + limits.maxQueuedCalls;
        if (this.#inFlight + this.#queue.length >= maxPending) {
            throw new Error(`Maximum pending host calls (${maxPending}) exceeded.`);
        }
        const deferred = vm.newPromise();
        this.#deferreds.add(deferred);
        if (countAsCall) this.#toolCalls += 1;

        const settle = (
            outcome: { ok: true; value: JsonValue | undefined } | { ok: false; error: unknown },
        ) => {
            this.#inFlight = Math.max(0, this.#inFlight - 1);
            this.#deferreds.delete(deferred);
            if (this.#disposed || signal.aborted) {
                if (deferred.alive) deferred.dispose();
                this.#wake();
                return;
            }
            try {
                if (!outcome.ok) throw outcome.error;
                runSyncSlice(() => {
                    const h = toQuickJsHandle(vm, jsonParseHandle, outcome.value);
                    try {
                        deferred.resolve(h);
                    } finally {
                        h.dispose();
                    }
                });
            } catch (error) {
                const errH = vm.newError(Errors.message(error));
                deferred.reject(errH);
                errH.dispose();
            } finally {
                if (deferred.alive) deferred.dispose();
                this.drainPendingJobs();
                while (
                    !this.#disposed &&
                    !signal.aborted &&
                    this.#inFlight < limits.maxConcurrentCalls &&
                    this.#queue.length > 0
                ) {
                    this.#queue.shift()!();
                }
                this.#wake();
            }
        };

        const start = () => {
            if (this.#disposed || signal.aborted) {
                this.#deferreds.delete(deferred);
                if (deferred.alive) deferred.dispose();
                this.#wake();
                return;
            }
            this.#inFlight += 1;
            void Promise.resolve()
                .then(() => {
                    signal.throwIfAborted();
                    return operation();
                })
                .then(
                    (value) => settle({ ok: true, value }),
                    (error: unknown) => settle({ ok: false, error }),
                );
        };

        if (this.#inFlight < limits.maxConcurrentCalls) start();
        else this.#queue.push(start);
        return deferred.handle;
    }

    dispose(): void {
        this.#disposed = true;
        this.opts.signal.removeEventListener("abort", this.#onAbort);
        this.#wake();
        this.#queue.length = 0;
        for (const t of this.#timers) clearTimeout(t);
        this.#timers.clear();
        for (const d of this.#deferreds) if (d.alive) d.dispose();
        this.#deferreds.clear();
    }

    #wake(): void {
        const cb = this.#waiter;
        this.#waiter = undefined;
        cb?.();
    }
}

function installHostPrimitives(
    vm: QuickJSContext,
    opts: {
        readonly bridge: QuickJsHostBridge;
        readonly emitLog: (level: CodeLogLevel, text: string) => boolean;
        readonly isLogsTruncated: () => boolean;
        readonly limits: Pick<QuickJsEngineLimits, "maxTimeoutMs">;
        readonly scheduler: AsyncScheduler;
        readonly signal: AbortSignal;
    },
): void {
    const hostObj = vm.newObject();
    const bind = (name: string, fn: (...args: QuickJSHandle[]) => QuickJSHandle | void) => {
        const h = vm.newFunction(name, fn);
        vm.setProp(hostObj, name, h);
        h.dispose();
    };
    const optStr = (h?: QuickJSHandle) =>
        h === undefined || vm.typeof(h) === "undefined" ? undefined : vm.getString(h);
    const parseJson = <T>(h: QuickJSHandle): T => JSON.parse(vm.getString(h)) as T;

    bind("log", (levelH, textH) => {
        if (opts.isLogsTruncated()) return vm.false;
        const ok = opts.emitLog(
            vm.getString(levelH!) as CodeLogLevel,
            textH === undefined ? "" : vm.getString(textH),
        );
        return ok ? vm.true : vm.false;
    });
    bind("help", (t, f, l, id) =>
        vm.newString(opts.bridge.help(optStr(t), optStr(f), optStr(l), optStr(id))),
    );
    bind("defaultWorkspace", (l) => {
        const ws = opts.bridge.defaultWorkspace?.(vm.getString(l!));
        return ws === undefined ? vm.undefined : vm.newString(ws);
    });
    bind("instanceObjects", (l) =>
        vm.newString(JSON.stringify(opts.bridge.instanceObjects(vm.getString(l!)))),
    );
    const bindAsync = <T>(
        name: string,
        countAsCall: boolean,
        decode: (...args: QuickJSHandle[]) => T,
        run: (arg: T) => Promise<JsonValue | undefined>,
    ) =>
        bind(name, (...args) => {
            const decoded = decode(...args);
            return opts.scheduler.bridgeAsync(() => run(decoded), countAsCall);
        });
    bindAsync(
        "invoke",
        true,
        (p) => parseJson<Omit<Parameters<QuickJsHostBridge["invoke"]>[0], "signal">>(p!),
        (payload) => opts.bridge.invoke({ ...payload, signal: opts.signal }),
    );
    bindAsync(
        "openHandle",
        false,
        (p) => parseJson<Omit<Parameters<QuickJsHostBridge["openHandle"]>[0], "signal">>(p!),
        (payload) => opts.bridge.openHandle({ ...payload, signal: opts.signal }),
    );
    bindAsync(
        "invokeHandle",
        true,
        (p, idH) => ({
            ...parseJson<
                Omit<Parameters<QuickJsHostBridge["invokeHandle"]>[0], "handleId" | "signal">
            >(p!),
            handleId: vm.getString(idH!),
        }),
        (payload) => opts.bridge.invokeHandle({ ...payload, signal: opts.signal }),
    );
    bindAsync(
        "ready",
        false,
        (p) => parseJson<{ instance?: string; workspace?: string }>(p!),
        (payload) => opts.bridge.ready({ ...payload, signal: opts.signal }),
    );
    bind("sleep", (msH) => {
        const raw = vm.getNumber(msH!);
        const ms = Number.isFinite(raw) && raw > 0 ? Math.min(raw, opts.limits.maxTimeoutMs) : 0;
        return opts.scheduler.bridgeAsync(
            () =>
                new Promise<undefined>((resolve, reject) => {
                    if (opts.signal.aborted) {
                        reject(new Error("sleep aborted"));
                        return;
                    }
                    const onAbort = () => {
                        clearTimeout(t);
                        opts.scheduler.trackTimer(t, false);
                        reject(new Error("sleep aborted"));
                    };
                    const t = setTimeout(() => {
                        opts.signal.removeEventListener("abort", onAbort);
                        opts.scheduler.trackTimer(t, false);
                        resolve(undefined);
                    }, ms);
                    t.unref?.();
                    opts.scheduler.trackTimer(t, true);
                    opts.signal.addEventListener("abort", onAbort, { once: true });
                }),
            false,
        );
    });
    vm.setProp(vm.global, "__devshell_host__", hostObj);
    hostObj.dispose();
}

export class QuickJsEngine {
    readonly #limits: QuickJsEngineLimits;

    constructor(limits: Partial<QuickJsEngineLimits> = {}) {
        this.#limits = Object.freeze({ ...DEFAULT_QUICKJS_LIMITS, ...limits });
    }

    get limits(): QuickJsEngineLimits {
        return this.#limits;
    }

    async evaluate(input: {
        readonly bridge: QuickJsHostBridge;
        readonly filename?: string;
        readonly limits?: Partial<QuickJsEngineLimits>;
        readonly onClose?: () => Promise<void>;
        readonly onLog?: (entry: CodeLogEntry) => void;
        readonly signal?: AbortSignal;
        readonly source: string;
        readonly timeoutDetails?: () => Record<string, JsonValue> | undefined;
        readonly timeoutMs?: number;
    }): Promise<{
        readonly durationMs: number;
        readonly hasValue: boolean;
        readonly logs: readonly CodeLogEntry[];
        readonly toolCalls: number;
        readonly truncatedLogs: boolean;
        readonly truncatedValue: boolean;
        readonly value?: JsonValue;
    }> {
        const startedAt = Date.now();
        const limits: QuickJsEngineLimits = { ...this.#limits, ...input.limits };
        const timeoutMs = resolveCodeEvalTimeoutMs(input.timeoutMs, limits);
        const maxSyncCpuMs = Math.min(
            timeoutMs,
            limits.maxSyncCpuMs ?? DEFAULT_QUICKJS_SYNC_CPU_MS,
        );
        const filename = input.filename ?? "<eval>.js";

        const execCtrl = new AbortController();
        let timedOut = false;
        let syncCpuExceeded = false;
        let cancelled = false;
        let syncDeadline = Number.POSITIVE_INFINITY;
        const deadlineMs = Date.now() + timeoutMs;
        const runSyncSlice = <T>(work: () => T): T => {
            const prev = syncDeadline;
            syncDeadline = Math.min(prev, Math.min(deadlineMs, Date.now() + maxSyncCpuMs));
            try {
                return work();
            } finally {
                syncDeadline = prev;
            }
        };

        let interrupt!: () => void;
        const interrupted = new Promise<void>((r) => {
            interrupt = r;
        });
        const evalCancelled = () =>
            createRemoteError({
                code: controlErrorCodes.codeEvalCancelled,
                message: "Code execution was cancelled.",
                retryable: false,
            });
        const onOuterAbort = () => {
            interrupt();
            cancelled = true;
            execCtrl.abort(input.signal?.reason ?? new Error("Code execution was cancelled."));
        };
        if (input.signal?.aborted === true) {
            throw evalCancelled();
        }
        input.signal?.addEventListener("abort", onOuterAbort, { once: true });

        const timer = setTimeout(() => {
            interrupt();
            timedOut = true;
            execCtrl.abort(new Error(`Code execution timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();

        const logs: CodeLogEntry[] = [];
        let logBytes = 2;
        let truncatedLogs = false;
        const emitLog = (level: CodeLogLevel, text: string): boolean => {
            if (truncatedLogs) return false;
            const entry: CodeLogEntry = { level, text, timestampMs: Date.now() };
            const bytes = Buffer.byteLength(JSON.stringify(entry)) + (logs.length === 0 ? 0 : 1);
            if (logBytes + bytes > limits.maxLogBytes) {
                truncatedLogs = true;
                return false;
            }
            logBytes += bytes;
            logs.push(entry);
            input.onLog?.(entry);
            return true;
        };

        const errorDetails = (): Record<string, JsonValue> | undefined => {
            const d: Record<string, JsonValue> = { ...(input.timeoutDetails?.() ?? {}) };
            if (logs.length > 0) d.logs = logs.slice(-20) as unknown as JsonValue;
            return Object.keys(d).length === 0 ? undefined : d;
        };
        const evalFailed = (message: string) =>
            createRemoteError({
                code: controlErrorCodes.codeEvalFailed,
                details: errorDetails(),
                message,
                retryable: false,
            });
        const checkExecution = () => {
            if (timedOut || syncCpuExceeded || Date.now() >= deadlineMs) {
                const limit = syncCpuExceeded ? maxSyncCpuMs : timeoutMs;
                const details = errorDetails();
                throw createRemoteError({
                    code: controlErrorCodes.codeEvalTimeout,
                    ...(details ? { details } : {}),
                    message: syncCpuExceeded
                        ? `Code execution exceeded synchronous CPU limit (${limit}ms).`
                        : `Code execution timed out after ${limit}ms.`,
                    retryable: false,
                });
            }
            if (cancelled) throw evalCancelled();
        };

        let lease: QuickJsModuleLease | undefined;
        let runtime: QuickJSRuntime | undefined;
        let vm: QuickJSContext | undefined;
        let formatErrorHandle: QuickJSHandle | undefined;
        let serializeHandle: QuickJSHandle | undefined;
        let jsonParseHandle: QuickJSHandle | undefined;
        let scheduler: AsyncScheduler | undefined;
        try {
            lease = await moduleCache.acquire();
            runtime = lease.module.newRuntime();
            runtime.setMemoryLimit(limits.maxMemoryBytes);
            runtime.setMaxStackSize(limits.maxStackBytes);
            runtime.setInterruptHandler(() => {
                const now = Date.now();
                if (now >= deadlineMs) return (timedOut = true);
                if (now >= syncDeadline) return (syncCpuExceeded = true);
                return timedOut || syncCpuExceeded || cancelled;
            });
            vm = runtime.newContext();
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
                signal: execCtrl.signal,
                vm,
            });
            installHostPrimitives(vm, {
                bridge: input.bridge,
                emitLog,
                isLogsTruncated: () => truncatedLogs,
                limits,
                scheduler,
                signal: execCtrl.signal,
            });

            const bootRes = runSyncSlice(() =>
                vm!.evalCode(
                    buildBootstrapScript(input.bridge.catalog),
                    "<devshell-bootstrap>.js",
                    JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
                ),
            );
            if (bootRes.error !== undefined) {
                const detail = formatQuickJsError(vm, bootRes.error);
                bootRes.error.dispose();
                throw new Error(`DevShell runtime bootstrap failed: ${detail}`);
            }
            try {
                serializeHandle = vm.getProp(bootRes.value, "serialize");
                formatErrorHandle = vm.getProp(bootRes.value, "formatError");
            } finally {
                bootRes.value.dispose();
            }
            const dump = (handle: QuickJSHandle) =>
                runSyncSlice(() => {
                    if (vm!.typeof(handle) === "undefined") return undefined;
                    const res = vm!.callFunction(serializeHandle!, vm!.undefined, handle);
                    if (res.error !== undefined) {
                        try {
                            const msg = formatQuickJsError(vm!, res.error, formatErrorHandle);
                            checkExecution();
                            throw evalFailed(msg);
                        } finally {
                            res.error.dispose();
                        }
                    }
                    try {
                        return vm!.getString(res.value);
                    } finally {
                        res.value.dispose();
                    }
                });

            const evaluated = runSyncSlice(() => evaluateUserSource(vm!, input.source, filename));
            if (evaluated.error !== undefined) {
                const msg = runSyncSlice(() =>
                    formatQuickJsError(vm!, evaluated.error!, formatErrorHandle),
                );
                evaluated.error.dispose();
                checkExecution();
                throw evalFailed(msg);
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
                                const prop = runSyncSlice(() => vm!.getProp(state.value, "value"));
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
                        let msg: string;
                        try {
                            msg = runSyncSlice(() =>
                                formatQuickJsError(vm!, state.error, formatErrorHandle),
                            );
                        } finally {
                            if (state.error.alive) state.error.dispose();
                        }
                        checkExecution();
                        throw evalFailed(msg);
                    }
                    if (!scheduler.hasPendingWork()) {
                        throw evalFailed(
                            "Script returned an unresolved Promise with no pending host operations.",
                        );
                    }
                    await scheduler.waitForEvent();
                }
            } finally {
                if (promiseHandle.alive) promiseHandle.dispose();
            }
        } finally {
            if (!execCtrl.signal.aborted) execCtrl.abort(new Error("Code execution finished."));
            let clean = true;
            const safeDispose = (fn: () => void) => {
                try {
                    fn();
                } catch {
                    clean = false;
                }
            };
            safeDispose(() => scheduler?.dispose());
            safeDispose(() => {
                if (formatErrorHandle?.alive) formatErrorHandle.dispose();
                if (serializeHandle?.alive) serializeHandle.dispose();
                if (jsonParseHandle?.alive) jsonParseHandle.dispose();
            });
            safeDispose(() => vm?.dispose());
            safeDispose(() => runtime?.dispose());
            try {
                lease?.release(!clean);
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

function objectExpressionSource(source: string): string {
    if (!source.includes(";") || !source.includes("{")) return source;
    const tokens = tokenizer(source, { allowAwaitOutsideFunction: true, ecmaVersion: "latest" });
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
