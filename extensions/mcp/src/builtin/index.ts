import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";
import type { ExtensionInstanceGenerationRetiredEvent } from "@portable-devshell/extension/instance";

import {
    createMcpCapabilityBinding,
    createMcpRuntime,
    type McpCapabilityController,
} from "./McpCapability.js";

export * from "./McpCapability.js";
export * from "./McpClientRuntime.js";
export * from "./McpProfileStore.js";

const activeControllers = new Set<McpCapabilityController>();

export function activate(context: ExtensionContext): void {
    const runtime = createMcpRuntime(context.paths.stateDirectory, context.version);
    const controller = createMcpCapabilityBinding(runtime);
    activeControllers.add(controller);
    context.register(capabilityObjects, "mcp", controller.binding);
}

export async function contextEnvironmentRetired(
    event: ExtensionContextEnvironmentRetiredEvent,
): Promise<void> {
    const controllers = [...activeControllers];
    await Promise.allSettled(
        controllers.map(
            async (controller) =>
                await controller.retireContext(
                    event.instance,
                    event.ctxId,
                    `Context ${event.ctxId} was ${event.reason} on instance ${event.instance}.`,
                ),
        ),
    );
}

export async function instanceGenerationRetired(
    event: ExtensionInstanceGenerationRetiredEvent,
): Promise<void> {
    const controllers = [...activeControllers];
    await Promise.allSettled(
        controllers.map(
            async (controller) =>
                await controller.retireInstance(
                    event.instance,
                    `Instance ${event.instance} runtime generation was retired.`,
                ),
        ),
    );
}

export async function deactivate(): Promise<void> {
    const controllers = [...activeControllers];
    activeControllers.clear();
    await Promise.allSettled(controllers.map(async (controller) => await controller.closeAll()));
}
