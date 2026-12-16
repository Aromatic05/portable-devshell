import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import {
    ContextScopeTracker,
    routeCtxId,
    type ExtensionContextEnvironmentRetiredEvent,
} from "@portable-devshell/extension/context";
import { routes, streams } from "@portable-devshell/extension/control";
import type { ExtensionInstanceGenerationRetiredEvent } from "@portable-devshell/extension/instance";
import { provides as serviceProvides } from "@portable-devshell/extension/service";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";
import { BrowserRuntime, identity } from "./Browser.js";
import { createBrowserCapabilityBinding, runBrowserCommand } from "./BrowserCapability.js";
import { parseSource } from "./Source.js";
import { BrowserStore, type BrowserTarget } from "./Store.js";

let runtime: BrowserRuntime | undefined;
let scopes: ContextScopeTracker | undefined;

function requireCapability<T>(capability: T | undefined, name: string): T {
    if (capability === undefined) {
        throw new Error(`Browser extension requires the "${name}" capability.`);
    }
    return capability;
}

function payload(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Browser request.");
    return value as Record<string, ExtensionJsonValue>;
}

function string(value: ExtensionJsonValue | undefined): string {
    if (typeof value !== "string") throw new Error("Expected a string.");
    return value;
}

export async function activate(context: ExtensionContext): Promise<void> {
    const database = requireCapability(context.capabilities.database, "database");
    const store = new BrowserStore(await database.open("browser"));
    await store.initialize();
    const browser = (runtime = new BrowserRuntime(context, store));
    const scopeTracker = (scopes = new ContextScopeTracker());

    context.register(capabilityObjects, "browser", createBrowserCapabilityBinding(browser, scopeTracker));
    context.register(applications, "browser", { source: { kind: "files", directory: "web" } });
    context.register(skillEntries, "devshell-browser", { directory: "skills/devshell-browser" });
    context.register(serviceProvides, "browser.render-extract@1", {
        async invoke(operation, input, invocation) {
            if (operation !== "renderExtract") {
                throw new Error(`Unsupported browser.render-extract@1 operation: ${operation}`);
            }
            if (!invocation.instance) {
                throw new Error("browser.render-extract@1 requires an instance in invocation context.");
            }
            const body = payload(input);
            const url = string(body.url);
            const profile = typeof body.profile === "string" && body.profile.length > 0 ? body.profile : "default";
            const waitMs = typeof body.waitMs === "number" ? body.waitMs : undefined;
            const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
            const target: BrowserTarget = { instance: invocation.instance, profile };
            return await scopeTracker.run(target.instance, invocation.ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(identity(target), target.instance, invocation.ctxId);
                return await browser.renderExtract(
                    target,
                    {
                        url,
                        ...(timeoutMs === undefined ? {} : { timeoutMs }),
                        ...(waitMs === undefined ? {} : { waitMs }),
                    },
                    signal,
                );
            });
        },
    });
    context.register(routes, "browser-request", async (request, invocation) => {
        if (invocation.peer !== "web") throw new Error("Browser Viewer requests require WebUI.");
        const ctxId = routeCtxId(invocation);
        const body = payload(request.payload);
        if (body.op === "runtimes") {
            const instanceObserve = requireCapability(context.capabilities.instanceObserve, "instanceObserve");
            const runtimes = await store.runtimes();
            const instances = await instanceObserve.list();
            return instances
                .filter((instance) => instance.enabled)
                .map((instance) => ({
                    instance: instance.name,
                    ready: instance.snapshot?.ready ?? false,
                    installed: runtimes.some((r) => r.instance === instance.name),
                }));
        }
        if (body.op === "bundles") {
            const assets = requireCapability(context.capabilities.assets, "assets");
            return (await assets.listBundles()).map((bundle) => bundle.generation);
        }
        const instance = string(body.instance);
        if (body.op === "profiles") return store.profiles(instance);
        if (body.op === "runtime-use") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, (signal) =>
                browser.useRuntime(instance, string(body.args), signal),
            );
        }
        const target = { instance, profile: string(body.profile) };
        identity(target);
        if (body.op === "profile-source") return store.profileSource(target);
        if (body.op === "profile-source-set") return browser.configureSource(target, parseSource(body.args));
        if (body.op === "credentials") return browser.credentials.names(target);
        if (body.op === "credentials-import") return browser.credentials.replace(target, string(body.args));
        if (body.op === "credentials-clear") {
            await browser.credentials.clear(target);
            return null;
        }
        if (body.op === "profile-delete") {
            await browser.removeProfile(target);
            scopeTracker.clearSession(identity(target));
            return null;
        }
        if (body.op === "files") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                if (await browser.existing(target)) scopeTracker.attachSession(identity(target), instance, ctxId);
                return (await browser.files(target, signal)).entries;
            });
        }
        if (body.op === "actions") return store.actions(target);
        if (body.op === "requests") return store.requests(target);
        if (body.op === "file-share") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                if (await browser.existing(target)) scopeTracker.attachSession(identity(target), instance, ctxId);
                return await browser.shareFile(target, string(body.args), signal);
            });
        }
        if (body.op === "command") {
            if (!Array.isArray(body.args)) throw new Error("Invalid Browser command.");
            return await runBrowserCommand(
                browser, scopeTracker, target, body.args.map(string), undefined, invocation.signal, ctxId,
            );
        }
        if (body.op === "state") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                const session = await browser.existing(target);
                if (session === undefined) return null;
                scopeTracker.attachSession(identity(target), instance, ctxId);
                return await session.request("state", null, { signal });
            });
        }
        if (body.op === "input") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                if (await browser.existing(target)) scopeTracker.attachSession(identity(target), instance, ctxId);
                return await browser.input(target, body.args, signal);
            });
        }
        throw new Error("Unknown Browser Viewer operation.");
    });
    context.register(streams, "browser-frames", async (stream, request, invocation) => {
        if (invocation.peer !== "web") throw new Error("Browser Viewer streams require WebUI.");
        const ctxId = routeCtxId(invocation);
        const body = payload(request.payload);
        const target = { instance: string(body.instance), profile: string(body.profile) };
        identity(target);
        await scopeTracker.run(target.instance, ctxId, invocation.signal, async (signal) => {
            const session = await browser.existing(target);
            if (!session) throw new Error("Open the browser first.");
            scopeTracker.attachSession(identity(target), target.instance, ctxId);
            for await (const frame of session.frames(signal)) await stream.write(frame);
        });
    });
}

export async function deactivate(): Promise<void> {
    const browser = runtime;
    const scopeTracker = scopes;
    runtime = undefined;
    scopes = undefined;
    await scopeTracker?.retireInstance(undefined, new Error("Browser extension deactivated."));
    if (browser !== undefined) {
        await browser.retire();
        await browser.store.close();
    }
}

export async function instanceGenerationRetired(event: ExtensionInstanceGenerationRetiredEvent): Promise<void> {
    await scopes?.retireInstance(event.instance, new Error(`Instance ${event.instance} generation was retired.`));
    await runtime?.retire(event.instance);
}

export async function contextEnvironmentRetired(event: ExtensionContextEnvironmentRetiredEvent): Promise<void> {
    const browser = runtime;
    if (browser === undefined || scopes === undefined) return;
    await scopes.retireContext(
        event.instance,
        event.ctxId,
        new Error(`Context ${event.ctxId} was ${event.reason}.`),
        async (sessionKey) => {
            const [instance, profile] = JSON.parse(sessionKey) as [string, string];
            await browser.close({ instance, profile });
        },
    );
}
