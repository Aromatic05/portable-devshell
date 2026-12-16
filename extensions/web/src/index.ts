import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { WebStore } from "./Store.js";
import { createWebCapabilityBinding } from "./WebCapability.js";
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

    context.register(capabilityObjects, "web", createWebCapabilityBinding(web));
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
