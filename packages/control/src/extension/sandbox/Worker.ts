import { parentPort, workerData, type MessagePort } from "node:worker_threads";

import type {
    ExtensionContext,
    ExtensionJsonValue,
    ExtensionLogger,
    ExtensionModule,
} from "@portable-devshell/extension";

import { ExtensionHostModuleResolver } from "../discovery/ModuleResolver.js";
import { readExtensionModule } from "../Entry.js";
import type {
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../registration/PointRegistry.js";
import { createControlExtensionSandboxPointRegistry } from "../registration/Points.js";
import {
    serializeSandboxError,
    type ExtensionSandboxInterfaceOperation,
    type ExtensionSandboxInvokeOperation,
    type ExtensionSandboxReadyDescriptor,
    type ExtensionSandboxRegistrationDescriptor,
    type ExtensionSandboxWorkerData,
} from "./bridge/Protocol.js";
import { hardenSandboxRuntime } from "./Hardening.js";
import {
    createSandboxWorkerCapabilityClients,
    type SandboxWorkerCapabilityClients,
} from "./worker/Capabilities.js";
import { SandboxProcessRuntimeManager } from "./worker/ProcessRuntime.js";
import { SandboxWorkerTransport } from "./worker/Transport.js";

const data = workerData as ExtensionSandboxWorkerData;
const registrations = new Map<
    string,
    {
        binding: unknown;
        descriptor: ExtensionJsonValue;
        id: string;
        pointId: string;
    }
>();
const sandboxPoints = createControlExtensionSandboxPointRegistry();
const transport = new SandboxWorkerTransport();
const processRuntime = new SandboxProcessRuntimeManager();
const capabilityClients: SandboxWorkerCapabilityClients =
    createSandboxWorkerCapabilityClients({
        declaredCapabilities: data.capabilities,
        hasConfig: Boolean(data.context.config),
        processRuntime,
        requestCapability: transport.requestCapability,
    });
const hostModules = new ExtensionHostModuleResolver(import.meta.url, {
    deniedSpecifiers: ["node:vm", "vm"],
});
const hostModulesLease = hostModules.register(
    data.codeDirectory,
    data.hostDependencies,
);
const scheduleFatal = process.nextTick.bind(process);
let extensionModule: ExtensionModule | undefined;

void bootstrap().catch((error: unknown) => fatal(error));

async function bootstrap(): Promise<void> {
    const parent = requireParentPort();
    const port = await new Promise<MessagePort>((resolve, reject) => {
        parent.once("message", (message: unknown) => {
            if (!isBootstrapMessage(message)) {
                reject(
                    new TypeError(
                        "Extension sandbox bootstrap message is invalid.",
                    ),
                );
                return;
            }
            resolve(message.port);
        });
    });
    parent.close();
    hardenSandboxRuntime();
    transport.attach(
        port,
        {
            onConfigChange: (change) =>
                capabilityClients.handleConfigChange(change),
            onConfigCoreChange: (change) =>
                capabilityClients.handleConfigCoreChange(change),
            onInvoke: async (id, operation) => await invoke(id, operation),
            onProcessClosed: (processId, exit) =>
                processRuntime.handleClosed(processId, exit),
            onProcessMessage: (processId, message) =>
                processRuntime.handleMessage(processId, message),
            onProcessStderr: (processId, chunk) =>
                processRuntime.handleStderr(processId, chunk),
            onProcessStdout: (processId, chunk) =>
                processRuntime.handleStdout(processId, chunk),
            onWorkerSessionClosed: (sessionId) =>
                capabilityClients.handleWorkerSessionClosed(sessionId),
        },
        fatal,
    );
    await initialize();
}

async function initialize(): Promise<void> {
    try {
        extensionModule = readExtensionModule(
            await import(data.entryUrl),
            data.context.id,
        );
        await extensionModule.activate(createContext());
        transport.send({ descriptor: describeRegistrations(), type: "ready" });
    } catch (error) {
        transport.send({
            error: serializeSandboxError(error),
            type: "initError",
        });
    }
}

async function invoke(
    id: string,
    operation: ExtensionSandboxInvokeOperation,
): Promise<void> {
    if (extensionModule === undefined) {
        transport.send({
            error: serializeSandboxError(
                new Error("Extension sandbox module is unavailable."),
            ),
            id,
            type: "invokeError",
        });
        return;
    }
    const module = extensionModule;
    await transport.runInvocation(id, async (signal) => {
        switch (operation.kind) {
            case "binding": {
                const binding = requireRegistration(
                    operation.pointId,
                    operation.id,
                );
                return await sandboxPoints.invokeBinding(
                    operation.pointId,
                    binding,
                    operation.input,
                    signal,
                    pointInvocationContext(operation.id, id, signal),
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
                await module.instanceGenerationRetired?.({
                    instance: operation.instance,
                });
                return undefined;
        }
    });
}

function createContext(): ExtensionContext {
    const register: ExtensionContext["register"] = (point, id, binding) => {
        registerBinding(point.id, id, binding);
    };
    return Object.freeze({
        capabilities: capabilityClients.capabilities,
        ...(capabilityClients.config === undefined
            ? {}
            : { config: capabilityClients.config }),
        generation: data.context.generation,
        id: data.context.id,
        logger: createLogger(),
        paths: Object.freeze({ ...data.context.paths }),
        register,
        version: data.context.version,
    });
}

function createLogger(): ExtensionLogger {
    const write = (
        level: "debug" | "error" | "info" | "warn",
        message: string,
        details?: ExtensionJsonValue,
    ) => {
        transport.send({
            ...(details === undefined ? {} : { details }),
            level,
            message,
            type: "log",
        });
    };
    const logger: ExtensionLogger = {
        debug: (message, details) => write("debug", message, details),
        error: (message, details) => write("error", message, details),
        info: (message, details) => write("info", message, details),
        warn: (message, details) => write("warn", message, details),
    };
    return Object.freeze(logger);
}

function registerBinding(pointId: string, id: string, binding: unknown): void {
    const key = registrationKey(pointId, id);
    if (registrations.has(key)) {
        throw new TypeError(
            `Extension ${data.context.id} registered ${pointId}/${id} more than once.`,
        );
    }
    const descriptor = sandboxPoints.describeBinding(
        pointId,
        binding,
        pointContext(id),
    );
    registrations.set(key, { binding, descriptor, id, pointId });
}

function describeRegistrations(): ExtensionSandboxReadyDescriptor {
    const descriptors: ExtensionSandboxRegistrationDescriptor[] = [];
    for (const registration of registrations.values()) {
        descriptors.push(
            Object.freeze({
                descriptor: registration.descriptor,
                id: registration.id,
                pointId: registration.pointId,
            }),
        );
    }
    return Object.freeze({ registrations: Object.freeze(descriptors) });
}

function pointContext(id: string): ExtensionPointValidationContext {
    return Object.freeze({
        codeDirectory: data.codeDirectory,
        extensionId: data.context.id,
        id,
    });
}

function pointInvocationContext(
    id: string,
    invocationId: string,
    signal: AbortSignal,
): ExtensionPointSandboxInvocationContext {
    return Object.freeze({
        ...pointContext(id),
        requestInterface: async (
            operation: string,
            input?: ExtensionJsonValue,
        ) =>
            await transport.requestInterface(
                invocationId,
                operation as ExtensionSandboxInterfaceOperation,
                input,
                signal,
            ),
    });
}

function requireRegistration(pointId: string, id: string): unknown {
    const binding = registrations.get(registrationKey(pointId, id))?.binding;
    if (binding !== undefined) return binding;
    throw new Error(`Extension registration is unavailable: ${pointId}/${id}.`);
}

function registrationKey(pointId: string, id: string): string {
    return `${pointId}\u0000${id}`;
}

function fatal(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    transport.sendRuntimeFault(failure);
    scheduleFatal(() => {
        throw failure;
    });
}

function requireParentPort(): NonNullable<typeof parentPort> {
    if (parentPort === null) {
        throw new Error(
            "Extension sandbox worker requires a parent MessagePort.",
        );
    }
    return parentPort;
}

function isBootstrapMessage(value: unknown): value is {
    port: MessagePort;
    type: "extensionSandboxBootstrap";
} {
    if (typeof value !== "object" || value === null) return false;
    const candidate = value as { port?: unknown; type?: unknown };
    return (
        candidate.type === "extensionSandboxBootstrap" &&
        typeof candidate.port === "object" &&
        candidate.port !== null &&
        "postMessage" in candidate.port &&
        typeof (candidate.port as { postMessage?: unknown }).postMessage ===
            "function"
    );
}
