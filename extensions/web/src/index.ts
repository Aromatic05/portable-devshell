import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import {
    ContextScopeTracker,
    type ExtensionContextEnvironmentRetiredEvent,
} from "@portable-devshell/extension/context";
import type { ExtensionInstanceGenerationRetiredEvent } from "@portable-devshell/extension/instance";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { WebStore } from "./Store.js";
import { createWebCapabilityBinding } from "./WebCapability.js";
import { WebRuntime } from "./WebRuntime.js";

let runtime: WebRuntime | undefined;
let scopes: ContextScopeTracker | undefined;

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
    const scopeTracker = (scopes = new ContextScopeTracker());

    context.register(capabilityObjects, "web", createWebCapabilityBinding(web, scopeTracker));
    context.register(skillEntries, "devshell-web", {
        directory: "skills/devshell-web",
    });
}

export async function deactivate(): Promise<void> {
    const web = runtime;
    const scopeTracker = scopes;
    runtime = undefined;
    scopes = undefined;
    await scopeTracker?.retireInstance(undefined, new Error("Web extension deactivated."));
    if (web !== undefined) {
        await web.retire();
        await web.store.close();
    }
}

export async function instanceGenerationRetired(
    event: ExtensionInstanceGenerationRetiredEvent,
): Promise<void> {
    await scopes?.retireInstance(
        event.instance,
        new Error(`Instance ${event.instance} generation was retired.`),
    );
    await runtime?.retire(event.instance);
}

export async function contextEnvironmentRetired(
    event: ExtensionContextEnvironmentRetiredEvent,
): Promise<void> {
    const web = runtime;
    if (web === undefined || scopes === undefined) return;
    await scopes.retireContext(
        event.instance,
        event.ctxId,
        new Error(`Context ${event.ctxId} was ${event.reason}.`),
        async (instance) => {
            await web.closeSession(instance);
        },
    );
}
