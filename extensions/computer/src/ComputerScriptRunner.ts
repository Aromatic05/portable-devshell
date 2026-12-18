import type { QuickJSDeferredPromise, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";

const JS_EVAL_FLAG_ASYNC = 1 << 7;
const DEFAULT_TIMEOUT_MS = 60_000;
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const STACK_LIMIT_BYTES = 512 * 1024;

const COMPUTER_METHODS = [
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
] as const;

interface LoadedQuickJs {
    readonly evalFlags: {
        readonly JS_EVAL_FLAG_STRICT: number;
        readonly JS_EVAL_TYPE_GLOBAL: number;
    };
    readonly module: QuickJSWASMModule;
}

let cachedQuickJs: Promise<LoadedQuickJs> | undefined;

function loadQuickJs(): Promise<LoadedQuickJs> {
    if (cachedQuickJs === undefined) {
        cachedQuickJs = (async () => {
            const { EvalFlags, newQuickJSWASMModuleFromVariant } =
                await import("quickjs-emscripten");
            const module = await newQuickJSWASMModuleFromVariant(
                import("@jitl/quickjs-ng-wasmfile-release-sync") as never,
            );
            return { evalFlags: EvalFlags, module };
        })().catch((error: unknown) => {
            cachedQuickJs = undefined;
            throw error;
        });
    }
    return cachedQuickJs;
}

function retireQuickJs(loaded: Promise<LoadedQuickJs>): void {
    if (cachedQuickJs === loaded) {
        cachedQuickJs = undefined;
    }
}

export interface ComputerScriptResult {
    readonly logs: string[];
    readonly value: ExtensionJsonValue;
}

/**
 * Restricted QuickJS-NG sandbox for `devshell computer run "<js>"` (non-Code-Mode JS entry).
 * Injects the exact same `computer` API object as `devshell.computer`, plus `console` and `sleep`.
 */
export async function runComputerScript(options: {
    readonly actor: "model" | "cli";
    readonly binding: CodeObjectBinding;
    readonly instance: string;
    readonly requestId: string;
    readonly signal: AbortSignal;
    readonly source: string;
    readonly timeoutMs?: number;
    readonly workspace?: string;
}): Promise<ComputerScriptResult> {
    options.signal.throwIfAborted();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(options.signal.reason);
    options.signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(
        () => controller.abort(new Error(`Computer script timed out after ${timeoutMs}ms.`)),
        timeoutMs,
    );

    const loadedPromise = loadQuickJs();
    const { evalFlags, module: mod } = await loadedPromise;
    const runtime = mod.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);
    runtime.setInterruptHandler(() => controller.signal.aborted);

    const vm = runtime.newContext();
    const logs: string[] = [];
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const activeDeferreds = new Set<QuickJSDeferredPromise>();
    const pendingPromises = new Set<Promise<void>>();
    let disposed = false;
    let wakePump: (() => void) | undefined;
    const notifyPump = () => {
        const w = wakePump;
        wakePump = undefined;
        w?.();
    };

    const jsonParseHandle = vm.unwrapResult(vm.evalCode("JSON.parse"));

    const toHandle = (value: ExtensionJsonValue | undefined): QuickJSHandle => {
        if (value === undefined) return vm.undefined;
        if (value === null) return vm.null;
        const json = vm.newString(JSON.stringify(value));
        try {
            return vm.unwrapResult(vm.callFunction(jsonParseHandle, vm.undefined, json));
        } finally {
            json.dispose();
        }
    };

    const settleDeferred = (
        deferred: QuickJSDeferredPromise,
        outcome:
            { ok: true; value: ExtensionJsonValue | undefined } | { ok: false; error: unknown },
    ) => {
        if (!activeDeferreds.delete(deferred) || disposed) return;
        try {
            if (outcome.ok) {
                const h = toHandle(outcome.value);
                deferred.resolve(h);
                h.dispose();
            } else {
                const msg = vm.newString(
                    outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
                );
                deferred.reject(msg);
                msg.dispose();
            }
            runtime.executePendingJobs();
        } finally {
            deferred.dispose();
            notifyPump();
        }
    };

    const invokeFn = vm.newFunction("__invoke", (methodHandle, inputJsonHandle) => {
        const method = vm.getString(methodHandle);
        const inputJson = vm.getString(inputJsonHandle);
        const input = (inputJson.length > 0 ? JSON.parse(inputJson) : {}) as ExtensionJsonValue;
        const deferred = vm.newPromise();
        activeDeferreds.add(deferred);
        const task = Promise.resolve()
            .then(() =>
                options.binding.invoke(method, input, {
                    audience: options.actor === "model" ? "model" : "native",
                    instance: options.instance,
                    localOwner: options.actor !== "model",
                    parentCallId: options.requestId,
                    requestId: options.requestId,
                    signal: controller.signal,
                    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
                }),
            )
            .then(
                (res) => settleDeferred(deferred, { ok: true, value: res }),
                (err) => settleDeferred(deferred, { error: err, ok: false }),
            )
            .finally(() => {
                pendingPromises.delete(task);
            });
        pendingPromises.add(task);
        return deferred.handle;
    });

    const sleepFn = vm.newFunction("__sleep", (msHandle) => {
        const ms = Math.max(0, Math.min(30_000, Number(vm.dump(msHandle)) || 0));
        const deferred = vm.newPromise();
        activeDeferreds.add(deferred);
        const t = setTimeout(() => {
            activeTimers.delete(t);
            settleDeferred(deferred, { ok: true, value: undefined });
        }, ms);
        activeTimers.add(t);
        return deferred.handle;
    });

    const logFn = vm.newFunction("__log", (msgHandle) => {
        if (logs.length < 200) logs.push(vm.getString(msgHandle));
    });

    vm.setProp(vm.global, "__invoke", invokeFn);
    vm.setProp(vm.global, "__sleep", sleepFn);
    vm.setProp(vm.global, "__log", logFn);
    invokeFn.dispose();
    sleepFn.dispose();
    logFn.dispose();

    const bootstrap = `
(() => {
  const invoke = globalThis.__invoke;
  const doSleep = globalThis.__sleep;
  const doLog = globalThis.__log;
  delete globalThis.__invoke;
  delete globalThis.__sleep;
  delete globalThis.__log;
  const methods = ${JSON.stringify(COMPUTER_METHODS)};
  const makeScope = (defaults) => {
    const obj = {};
    for (const m of methods) {
      obj[m] = (input) => invoke(m, JSON.stringify({ ...defaults, ...(input || {}) }));
    }
    return Object.freeze(obj);
  };
  const fn = (target) => {
    const scope = typeof target === "string" ? { windowId: target } : (target && typeof target === "object" ? target : {});
    return makeScope(scope);
  };
  Object.assign(fn, makeScope({}));
  globalThis.computer = Object.freeze(fn);
  globalThis.sleep = (ms) => doSleep(ms);
  const fmt = (...args) => args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ");
  globalThis.console = Object.freeze({
    log: (...a) => doLog(fmt(...a)),
    info: (...a) => doLog(fmt(...a)),
    warn: (...a) => doLog(fmt(...a)),
    error: (...a) => doLog(fmt(...a)),
  });
})();
`;

    try {
        vm.unwrapResult(vm.evalCode(bootstrap, "<computer-bootstrap>")).dispose();
        const trimmed = options.source.trim();
        const asyncFlags =
            evalFlags.JS_EVAL_TYPE_GLOBAL | evalFlags.JS_EVAL_FLAG_STRICT | JS_EVAL_FLAG_ASYNC;
        const wrapped = trimmed.includes("return ")
            ? `await (async () => {\n${trimmed}\n})()`
            : trimmed;
        const evalRes = vm.evalCode(wrapped, "<computer-script>", asyncFlags);
        if (evalRes.error !== undefined) {
            const err = vm.dump(evalRes.error);
            evalRes.error.dispose();
            throw new Error(
                typeof err === "object" && err && "message" in err
                    ? String((err as { message: unknown }).message)
                    : String(err),
            );
        }
        const promiseHandle = evalRes.value;
        try {
            let finalState = vm.getPromiseState(promiseHandle);
            while (finalState.type === "pending") {
                runtime.executePendingJobs();
                finalState = vm.getPromiseState(promiseHandle);
                if (finalState.type !== "pending") break;
                if (controller.signal.aborted) {
                    throw controller.signal.reason instanceof Error
                        ? controller.signal.reason
                        : new Error("Computer script was aborted.");
                }
                await new Promise<void>((resolve) => {
                    const onAbort = () => resolve();
                    wakePump = () => {
                        controller.signal.removeEventListener("abort", onAbort);
                        resolve();
                    };
                    controller.signal.addEventListener("abort", onAbort, { once: true });
                });
            }
            if (finalState.type === "rejected") {
                const dumped = vm.dump(finalState.error);
                finalState.error.dispose();
                throw new Error(
                    typeof dumped === "object" && dumped && "message" in dumped
                        ? String((dumped as { message: unknown }).message)
                        : String(dumped),
                );
            }
            const raw = vm.dump(finalState.value);
            finalState.value.dispose();
            const unwrapped =
                raw !== null &&
                typeof raw === "object" &&
                "value" in (raw as Record<string, unknown>) &&
                Object.keys(raw as Record<string, unknown>).length === 1
                    ? (raw as { value: unknown }).value
                    : raw;
            let value: ExtensionJsonValue;
            if (unwrapped === undefined) {
                value = null;
            } else {
                let serialized: string | undefined;
                try {
                    serialized = JSON.stringify(unwrapped);
                } catch (error) {
                    throw new TypeError(
                        `Computer script return value is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
                if (serialized === undefined) {
                    throw new TypeError(
                        "Computer script return value must be JSON-serializable (functions and symbols are not supported).",
                    );
                }
                value = JSON.parse(serialized) as ExtensionJsonValue;
            }
            return { logs, value };
        } finally {
            promiseHandle.dispose();
        }
    } finally {
        disposed = true;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onParentAbort);
        for (const t of activeTimers) clearTimeout(t);
        activeTimers.clear();
        let cleanupFailed = false;
        for (const deferred of activeDeferreds) {
            try {
                deferred.dispose();
            } catch {
                cleanupFailed = true;
            }
        }
        activeDeferreds.clear();
        for (const disposeStep of [
            () => jsonParseHandle.dispose(),
            () => vm.dispose(),
            () => runtime.dispose(),
        ]) {
            try {
                disposeStep();
            } catch {
                cleanupFailed = true;
            }
        }
        if (cleanupFailed) {
            retireQuickJs(loadedPromise);
        }
    }
}
