import type { ExtensionContext } from "@portable-devshell/extension";
import { modelCommands, nativeCommands } from "@portable-devshell/extension/cli";
import { objects as codeObjects } from "@portable-devshell/extension/code";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { WebStore } from "./Store.js";
import { createWebCodeObject } from "./WebCodeObject.js";
import { executeWebModelCommand, executeWebNativeCommand } from "./WebCommand.js";
import { WebRuntime } from "./WebRuntime.js";

let runtime: WebRuntime | undefined;

function requireCapability<T>(capability: T | undefined, name: string): T {
    if (capability === undefined) {
        throw new Error(`Web extension requires the "${name}" capability.`);
    }
    return capability;
}

export async function activate(context: ExtensionContext): Promise<void> {
    const database = requireCapability(context.capabilities.database, "database");
    const store = new WebStore(await database.open("web"));
    await store.initialize();
    const web = (runtime = new WebRuntime(context, store));

    context.register(nativeCommands, "web", async (args, invocation) =>
        await executeWebNativeCommand(web, args, invocation),
    );
    context.register(modelCommands, "web", async (args, invocation) =>
        await executeWebModelCommand(web, args, invocation),
    );
    context.register(codeObjects, "web", createWebCodeObject(web));
    context.register(skillEntries, "devshell-web", {
        directory: "skills/devshell-web",
    });
}

export async function deactivate(): Promise<void> {
    const web = runtime;
    runtime = undefined;
    if (web !== undefined) {
        await web.retire();
        await web.store.close();
    }
}

export async function instanceGenerationRetired(event: {
    instance: string;
}): Promise<void> {
    await runtime?.retire(event.instance);
}
