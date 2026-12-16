import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";

import {
    createMcpCapabilityBinding,
    createMcpRuntime,
} from "./McpCapability.js";

export * from "./McpCapability.js";
export * from "./McpClientRuntime.js";
export * from "./McpProfileStore.js";

const activeClosers = new Set<() => Promise<void>>();

export function activate(context: ExtensionContext): void {
    const runtime = createMcpRuntime(
        context.paths.stateDirectory,
        context.version,
    );
    const controller = createMcpCapabilityBinding(runtime);
    activeClosers.add(controller.closeAll);
    context.register(capabilityObjects, "mcp", controller.binding);
}

export async function deactivate(): Promise<void> {
    const closers = [...activeClosers];
    activeClosers.clear();
    await Promise.allSettled(closers.map(async (closeAll) => await closeAll()));
}
