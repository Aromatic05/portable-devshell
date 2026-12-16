import { inspect } from "node:util";

import type { CodeLogLevel, JsonValue } from "@portable-devshell/shared";
import type { QuickJSContext } from "quickjs-emscripten";

import type { QuickJsEngineLimits } from "../Api.js";
import type { CodeBootstrapCatalog } from "../model/Bridge.js";
import type { AsyncScheduler } from "./AsyncScheduler.js";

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

export interface InstallHostPrimitivesOptions {
    readonly bridge: QuickJsHostBridge;
    readonly emitLog: (level: CodeLogLevel, text: string) => void;
    readonly limits: Pick<QuickJsEngineLimits, "maxTimeoutMs">;
    readonly scheduler: AsyncScheduler;
    readonly signal: AbortSignal;
}

export function installHostPrimitives(
    vm: QuickJSContext,
    options: InstallHostPrimitivesOptions,
): void {
    const hostObj = vm.newObject();

    const logFn = vm.newFunction("log", (levelHandle, argsHandle) => {
        const level = vm.getString(levelHandle) as CodeLogLevel;
        const dumped = vm.dump(argsHandle);
        const parts = Array.isArray(dumped) ? dumped : [dumped];
        const text = parts
            .map((part) =>
                typeof part === "string"
                    ? part
                    : inspect(part, {
                          colors: false,
                          depth: 6,
                          breakLength: 100,
                      }),
            )
            .join(" ");
        options.emitLog(level, text);
    });
    vm.setProp(hostObj, "log", logFn);
    logFn.dispose();

    const objectsFn = vm.newFunction("instanceObjects", (label) =>
        vm.newString(JSON.stringify(options.bridge.instanceObjects(vm.getString(label)))),
    );
    vm.setProp(hostObj, "instanceObjects", objectsFn);
    objectsFn.dispose();

    const defaultWorkspaceFn = vm.newFunction("defaultWorkspace", (label) => {
        const workspace = options.bridge.defaultWorkspace?.(vm.getString(label));
        return vm.newString(workspace ?? "");
    });
    vm.setProp(hostObj, "defaultWorkspace", defaultWorkspaceFn);
    defaultWorkspaceFn.dispose();

    const helpFn = vm.newFunction("help", (targetHandle, filterHandle, labelHandle, idHandle) => {
        const target =
            targetHandle === undefined ||
            vm.typeof(targetHandle) === "undefined"
                ? undefined
                : vm.getString(targetHandle);
        const filter =
            filterHandle === undefined ||
            vm.typeof(filterHandle) === "undefined"
                ? undefined
                : vm.getString(filterHandle);
        const label = labelHandle === undefined || vm.typeof(labelHandle) === "undefined"
            ? undefined : vm.getString(labelHandle);
        const handleId = idHandle === undefined || vm.typeof(idHandle) === "undefined"
            ? undefined : vm.getString(idHandle);
        return vm.newString(options.bridge.help(target, filter, label, handleId));
    });
    vm.setProp(hostObj, "help", helpFn);
    helpFn.dispose();

    const invokeFn = vm.newFunction("invoke", (payloadHandle) => {
        const payload = JSON.parse(vm.getString(payloadHandle)) as {
            input: JsonValue;
            instance?: string;
            method: string;
            objectId: string;
            workspace?: string;
        };
        return options.scheduler.bridgeAsync(
            async () =>
                await options.bridge.invoke({
                    input: payload.input,
                    ...(payload.instance === undefined
                        ? {}
                        : { instance: payload.instance }),
                    method: payload.method,
                    objectId: payload.objectId,
                    signal: options.signal,
                    ...(payload.workspace === undefined
                        ? {}
                        : { workspace: payload.workspace }),
                }),
            true,
        );
    });
    vm.setProp(hostObj, "invoke", invokeFn);
    invokeFn.dispose();

    const openHandleFn = vm.newFunction("openHandle", (payloadHandle) => {
        const payload = JSON.parse(vm.getString(payloadHandle)) as {
            instance?: string;
            objectId: string;
            target: JsonValue;
            workspace?: string;
        };
        return options.scheduler.bridgeAsync(
            async () =>
                await options.bridge.openHandle({
                    ...(payload.instance === undefined
                        ? {}
                        : { instance: payload.instance }),
                    objectId: payload.objectId,
                    signal: options.signal,
                    target: payload.target,
                    ...(payload.workspace === undefined
                        ? {}
                        : { workspace: payload.workspace }),
                }),
            false,
        );
    });
    vm.setProp(hostObj, "openHandle", openHandleFn);
    openHandleFn.dispose();

    const invokeHandleFn = vm.newFunction("invokeHandle", (payloadHandle, idHandle) => {
        const handleId = vm.getString(idHandle);
        const payload = JSON.parse(vm.getString(payloadHandle)) as {
            input: JsonValue;
            method: string;
            objectId: string;
        };
        return options.scheduler.bridgeAsync(
            async () =>
                await options.bridge.invokeHandle({
                    handleId,
                    input: payload.input,
                    method: payload.method,
                    objectId: payload.objectId,
                    signal: options.signal,
                }),
            true,
        );
    });
    vm.setProp(hostObj, "invokeHandle", invokeHandleFn);
    invokeHandleFn.dispose();

    const readyFn = vm.newFunction("ready", (payloadHandle) => {
        const payload = vm.dump(payloadHandle) as {
            instance?: string;
            workspace?: string;
        };
        return options.scheduler.bridgeAsync(
            async () =>
                await options.bridge.ready({
                    ...(payload.instance === undefined
                        ? {}
                        : { instance: payload.instance }),
                    signal: options.signal,
                    ...(payload.workspace === undefined
                        ? {}
                        : { workspace: payload.workspace }),
                }),
            false,
        );
    });
    vm.setProp(hostObj, "ready", readyFn);
    readyFn.dispose();

    const sleepFn = vm.newFunction("sleep", (msHandle) => {
        const rawMs = vm.getNumber(msHandle);
        const ms =
            Number.isFinite(rawMs) && rawMs > 0
                ? Math.min(rawMs, options.limits.maxTimeoutMs)
                : 0;
        return options.scheduler.bridgeAsync(
            () =>
                new Promise<undefined>((resolve, reject) => {
                    if (options.signal.aborted) {
                        reject(new Error("sleep aborted"));
                        return;
                    }
                    const onAbort = () => {
                        clearTimeout(t);
                        options.scheduler.unregisterTimer(t);
                        reject(new Error("sleep aborted"));
                    };
                    const t = setTimeout(() => {
                        options.signal.removeEventListener("abort", onAbort);
                        options.scheduler.unregisterTimer(t);
                        resolve(undefined);
                    }, ms);
                    t.unref?.();
                    options.scheduler.registerTimer(t);
                    options.signal.addEventListener("abort", onAbort, {
                        once: true,
                    });
                }),
            false,
        );
    });
    vm.setProp(hostObj, "sleep", sleepFn);
    sleepFn.dispose();

    vm.setProp(vm.global, "__devshell_host__", hostObj);
    hostObj.dispose();
}
