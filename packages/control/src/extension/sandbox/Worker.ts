import { Input } from "@portable-devshell/shared/util";
import { syncBuiltinESMExports } from "node:module";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";

import type {
    ExtensionContext,
    ExtensionJsonValue,
    ExtensionLogger,
    ExtensionModule,
} from "@portable-devshell/extension";

import { ExtensionHostModuleResolver } from "../discovery/ModuleResolver.js";
import { readExtensionModule } from "../Entry.js";
import { createControlExtensionSandboxPointRegistry } from "../registration/Points.js";
import {
    serializeSandboxError,
    type ExtensionSandboxInterfaceOperation,
    type ExtensionSandboxInvokeOperation,
    type ExtensionSandboxWorkerData,
} from "./bridge/Protocol.js";
import { createSandboxWorkerCapabilityClients } from "./worker/Capabilities.js";
import { SandboxProcessRuntimeManager } from "./worker/ProcessRuntime.js";
import { SandboxWorkerTransport } from "./worker/Transport.js";

const data = workerData as ExtensionSandboxWorkerData;
const registrations = new Map<
    string,
    { binding: unknown; descriptor: ExtensionJsonValue; id: string; pointId: string }
>();
const sandboxPoints = createControlExtensionSandboxPointRegistry();
const transport = new SandboxWorkerTransport();
const processRuntime = new SandboxProcessRuntimeManager();
const capabilityClients = createSandboxWorkerCapabilityClients({
    declaredCapabilities: data.capabilities,
    hasConfig: Boolean(data.context.config),
    processRuntime,
    requestCapability: transport.requestCapability,
});
const hostModules = new ExtensionHostModuleResolver(import.meta.url, {
    deniedSpecifiers: ["node:vm", "vm"],
});
const hostModulesLease = hostModules.register(data.codeDirectory, data.hostDependencies);
const scheduleFatal = process.nextTick.bind(process);
let extensionModule: ExtensionModule | undefined;

const pointContext = (id: string) =>
    Object.freeze({ codeDirectory: data.codeDirectory, extensionId: data.context.id, id });

function fatal(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    transport.sendRuntimeFault(failure);
    scheduleFatal(() => {
        throw failure;
    });
}

void bootstrap().catch(fatal);

async function bootstrap(): Promise<void> {
    if (parentPort === null)
        throw new Error("Extension sandbox worker requires a parent MessagePort.");
    const port = await new Promise<MessagePort>((resolve, reject) => {
        parentPort!.once("message", (message: unknown) => {
            const candidate = Input.isRecord(message) ? message : undefined;
            const maybePort = candidate?.port;
            if (
                candidate?.type !== "extensionSandboxBootstrap" ||
                typeof maybePort !== "object" ||
                maybePort === null ||
                typeof (maybePort as { postMessage?: unknown }).postMessage !== "function"
            ) {
                reject(new TypeError("Extension sandbox bootstrap message is invalid."));
                return;
            }
            resolve(maybePort as MessagePort);
        });
    });
    parentPort.close();
    hardenSandboxRuntime();
    transport.attach(
        port,
        {
            onConfigChange: (change) => capabilityClients.handleConfigChange(change),
            onConfigCoreChange: (change) => capabilityClients.handleConfigCoreChange(change),
            onInvoke: (id, operation) => invoke(id, operation),
            onProcessClosed: (processId, exit) => processRuntime.handleClosed(processId, exit),
            onProcessMessage: (processId, message) =>
                processRuntime.handleMessage(processId, message),
            onProcessStderr: (processId, chunk) => processRuntime.handleStderr(processId, chunk),
            onProcessStdout: (processId, chunk) => processRuntime.handleStdout(processId, chunk),
            onWorkerSessionClosed: (sessionId) =>
                capabilityClients.handleWorkerSessionClosed(sessionId),
        },
        fatal,
    );
    try {
        extensionModule = readExtensionModule(await import(data.entryUrl), data.context.id);
        const writeLog = (
            level: "debug" | "error" | "info" | "warn",
            message: string,
            details?: ExtensionJsonValue,
        ) => transport.send({ ...Input.compact({ details }), level, message, type: "log" });
        const logger = Object.freeze<ExtensionLogger>({
            debug: (message, details) => writeLog("debug", message, details),
            error: (message, details) => writeLog("error", message, details),
            info: (message, details) => writeLog("info", message, details),
            warn: (message, details) => writeLog("warn", message, details),
        });
        const context = Object.freeze<ExtensionContext>({
            capabilities: capabilityClients.capabilities,
            ...Input.compact({ config: capabilityClients.config }),
            generation: data.context.generation,
            id: data.context.id,
            logger,
            paths: Object.freeze({ ...data.context.paths }),
            register: (point, id, binding) => {
                const key = Input.registrationKey(point.id, id);
                if (registrations.has(key)) {
                    throw new TypeError(
                        `Extension ${data.context.id} registered ${point.id}/${id} more than once.`,
                    );
                }
                const descriptor = sandboxPoints.describeBinding(
                    point.id,
                    binding,
                    pointContext(id),
                );
                registrations.set(key, { binding, descriptor, id, pointId: point.id });
            },
            version: data.context.version,
        });
        await extensionModule.activate(context);
        transport.send({
            descriptor: Object.freeze({
                registrations: Object.freeze(
                    [...registrations.values()].map(({ descriptor, id, pointId }) =>
                        Object.freeze({ descriptor, id, pointId }),
                    ),
                ),
            }),
            type: "ready",
        });
    } catch (error) {
        transport.send({ error: serializeSandboxError(error), type: "initError" });
    }
}

async function invoke(id: string, operation: ExtensionSandboxInvokeOperation): Promise<void> {
    if (extensionModule === undefined) {
        transport.send({
            error: serializeSandboxError(new Error("Extension sandbox module is unavailable.")),
            id,
            type: "invokeError",
        });
        return;
    }
    const module = extensionModule;
    await transport.runInvocation(id, async (signal) => {
        switch (operation.kind) {
            case "binding": {
                const binding = registrations.get(
                    Input.registrationKey(operation.pointId, operation.id),
                )?.binding;
                if (binding === undefined)
                    throw new Error(
                        `Extension registration is unavailable: ${operation.pointId}/${operation.id}.`,
                    );
                return await sandboxPoints.invokeBinding(
                    operation.pointId,
                    binding,
                    operation.input,
                    signal,
                    Object.freeze({
                        ...pointContext(operation.id),
                        requestInterface: (op: string, input?: ExtensionJsonValue) =>
                            transport.requestInterface(
                                id,
                                op as ExtensionSandboxInterfaceOperation,
                                input,
                                signal,
                            ),
                    }),
                );
            }
            case "deactivate":
                await module.deactivate?.();
                hostModulesLease.release();
                hostModules.dispose();
                return undefined;
            case "contextEnvironmentRetired":
                await module.contextEnvironmentRetired?.({
                    ctxId: operation.ctxId,
                    instance: operation.instance,
                    reason: operation.reason,
                });
                return undefined;
            case "instanceGenerationRetired":
                await module.instanceGenerationRetired?.({ instance: operation.instance });
                return undefined;
        }
    });
}

const signalProcess = process.kill.bind(process);
const getBuiltinModule = process.getBuiltinModule?.bind(process);

function hardenSandboxRuntime(): void {
    Object.defineProperty(process, "kill", {
        configurable: false,
        enumerable: true,
        value: (pid: number, signal?: NodeJS.Signals | number): true => {
            if (signal !== 0 && (pid === process.pid || pid <= 0)) {
                throw new Error(
                    "Extension sandbox cannot signal the Control process or its process group.",
                );
            }
            return signal === undefined ? signalProcess(pid) : signalProcess(pid, signal);
        },
        writable: false,
    });
    Object.defineProperty(globalThis, "SharedArrayBuffer", {
        configurable: false,
        enumerable: false,
        value: undefined,
        writable: false,
    });
    const memory = WebAssembly.Memory;
    const guardedMemory: typeof WebAssembly.Memory = new Proxy(memory, {
        construct(target, argumentsList, newTarget): WebAssembly.Memory {
            const descriptor = argumentsList[0] as WebAssembly.MemoryDescriptor | undefined;
            if (descriptor?.shared === true) {
                throw new Error("Extension sandbox does not allow shared WebAssembly memory.");
            }
            return Reflect.construct(
                target,
                argumentsList,
                newTarget === guardedMemory ? target : newTarget,
            ) as WebAssembly.Memory;
        },
    });
    Object.defineProperty(WebAssembly, "Memory", {
        configurable: false,
        enumerable: true,
        value: guardedMemory,
        writable: false,
    });
    if (getBuiltinModule !== undefined) {
        Object.defineProperty(process, "getBuiltinModule", {
            configurable: false,
            enumerable: true,
            value: (id: string) => {
                if (id === "vm" || id === "node:vm") {
                    throw new Error(`Extension sandbox does not allow builtin module ${id}.`);
                }
                return getBuiltinModule(id);
            },
            writable: false,
        });
    }
    syncBuiltinESMExports();
}
