import type { ContextRuntimeOptions, ContextRuntime } from "./Api.js";


import { ContextService } from "./service/index.js";
import { ContextRegistry } from "./registry/index.js";
import { ContextEnvironmentService } from "./service/Scope.js";
import { ContextCleanupService } from "./service/Cleanup.js";





export function createContextRuntime(
    options: ContextRuntimeOptions,
): ContextRuntime {
    const registry = new ContextRegistry({
        ...(options.contextFile === undefined ? {} : { filePath: options.contextFile }),
        ...(options.objectRegistry === undefined ? {} : { objectRegistry: options.objectRegistry }),
        ...(options.remoteAcl === undefined ? {} : { remoteAcl: options.remoteAcl }),
    });
    const cleanup = new ContextCleanupService({
        contextRegistry: registry,
        environmentRetired: options.environmentRetired,
        environment: options.environment,
        runtime: options.runtime,
    });
    const environment = new ContextEnvironmentService({
        contextRegistry: registry,
        cleanup,
        environment: options.environment,
        leaseInstance: options.leaseInstance,
        process: options.process,
        ...(options.remoteAcl === undefined ? {} : { remoteAcl: options.remoteAcl }),
        runtime: options.runtime,
    });
    const service = new ContextService({
        cleanup,
        environment,
        environmentTransport: options.environment,
        leaseInstance: options.leaseInstance,
        process: options.process,
        registry,
        ...(options.remoteAcl === undefined ? {} : { remoteAcl: options.remoteAcl }),
    });
    return {
        api: service,
        initialize: async () => await service.initialize(),
        reconcile: async () => await service.reconcile(),
        close: () => registry.close(),
    };
}
