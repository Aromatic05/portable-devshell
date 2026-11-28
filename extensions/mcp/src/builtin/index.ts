import type { ExtensionContext } from "@portable-devshell/extension";
import {
    modelCommands,
    nativeCommands,
} from "@portable-devshell/extension/cli";
import { objects } from "@portable-devshell/extension/code";

import { createMcpCodeObject } from "./McpCodeObject.js";
import {
    createMcpCommandRuntime,
    executeMcpCommand,
    executeMcpModelCommand,
} from "./McpCommand.js";

export * from "./McpClientRuntime.js";
export * from "./McpCodeObject.js";
export * from "./McpCommand.js";
export * from "./McpProfileStore.js";

const activeClosers = new Set<() => Promise<void>>();

export function activate(context: ExtensionContext): void {
    const runtime = createMcpCommandRuntime(
        context.paths.stateDirectory,
        context.version,
    );
    const mcpCode = createMcpCodeObject(runtime);
    activeClosers.add(mcpCode.closeAll);
    context.register(
        nativeCommands,
        "mcp",
        async (argv, invocation) =>
            await executeMcpCommand(runtime, argv, invocation),
    );
    context.register(
        modelCommands,
        "mcp",
        async (argv, invocation) =>
            await executeMcpModelCommand(runtime, argv, invocation),
    );
    context.register(objects, "mcp", mcpCode.binding);
}

export async function deactivate(): Promise<void> {
    const closers = [...activeClosers];
    activeClosers.clear();
    await Promise.allSettled(closers.map(async (closeAll) => await closeAll()));
}
