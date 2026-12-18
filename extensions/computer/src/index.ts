import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type {
    CodeObjectInvocationContext,
    CodeObjectStream,
} from "@portable-devshell/extension/code";
import {
    ContextScopeTracker,
    type ExtensionContextEnvironmentRetiredEvent,
} from "@portable-devshell/extension/context";
import type { ExtensionInstanceGenerationRetiredEvent } from "@portable-devshell/extension/instance";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";
import { ComputerRuntime } from "./Computer.js";
import { createComputerCapabilityBinding } from "./ComputerCapability.js";
import { ComputerStore, type ComputerControlMode } from "./Store.js";

export {
    computerCapability,
    computerCapabilityDescriptor,
    createComputerCapabilityBinding,
} from "./ComputerCapability.js";

const DEFAULT_WEBRTC_STUN_SERVERS = ["stun:stun.cloudflare.com:3478"];

let runtime: ComputerRuntime | undefined;
let scopes: ContextScopeTracker | undefined;

async function readTrustedWebRtcConfig(context: ExtensionContext): Promise<{
    advertiseIps: string[];
    stunServers: string[];
}> {
    const coreConfig = context.capabilities.configCore;
    const readList = async (key: string): Promise<string[]> => {
        if (coreConfig === undefined) return [];
        try {
            const raw = await coreConfig.get(key);
            return Array.isArray(raw)
                ? raw.filter(
                      (entry): entry is string =>
                          typeof entry === "string" && entry.trim().length > 0,
                  )
                : [];
        } catch {
            return [];
        }
    };
    const [stunServers, advertiseIps] = await Promise.all([
        readList("network.stunServers"),
        readList("network.advertisePorts"),
    ]);
    return {
        advertiseIps,
        stunServers: stunServers.length > 0 ? stunServers : [...DEFAULT_WEBRTC_STUN_SERVERS],
    };
}

function requireCapability<T>(capability: T | undefined, name: string): T {
    if (capability === undefined)
        throw new Error(`Computer extension requires the "${name}" capability.`);
    return capability;
}

function payload(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid Computer request.");
    return value as Record<string, ExtensionJsonValue>;
}

function requireString(value: ExtensionJsonValue | undefined, label: string): string {
    if (typeof value !== "string" || value.length === 0)
        throw new Error(`Expected non-empty string for ${label}.`);
    return value;
}

export async function activate(context: ExtensionContext): Promise<void> {
    const database = requireCapability(context.capabilities.database, "database");
    const store = new ComputerStore(await database.open("computer"));
    await store.initialize();
    const computer = (runtime = new ComputerRuntime(context, store));
    const scopeTracker = (scopes = new ContextScopeTracker());
    const webrtcCleanups = new Map<string, () => void>();

    context.register(
        capabilityObjects,
        "computer",
        createComputerCapabilityBinding(computer, scopeTracker),
    );
    context.register(applications, "computer", { source: { kind: "files", directory: "web" } });
    context.register(skillEntries, "devshell-computer", { directory: "skills/devshell-computer" });

    context.register(capabilityObjects, "computer-viewer", {
        async invoke(
            method: string,
            input: ExtensionJsonValue,
            invocation: CodeObjectInvocationContext,
        ) {
            if (method !== "request") throw new Error(`Unknown Computer Viewer method: ${method}`);
            if (invocation.peer !== "web")
                throw new Error("Computer Viewer requests require WebUI.");
            const ctxId = invocation.ctxId;
            const body = payload(input);
            if (body.op === "runtimes") {
                const instanceObserve = requireCapability(
                    context.capabilities.instanceObserve,
                    "instanceObserve",
                );
                const [runtimes, instances] = await Promise.all([
                    store.runtimes(),
                    instanceObserve.list(),
                ]);
                return instances
                    .filter((inst) => inst.enabled)
                    .map((inst) => ({
                        installed: runtimes.some((r) => r.instance === inst.name),
                        instance: inst.name,
                        ready: inst.snapshot?.ready ?? false,
                    }));
            }
            if (body.op === "bundles") {
                const assets = requireCapability(context.capabilities.assets, "assets");
                return (await assets.listBundles()).map((bundle) => bundle.generation);
            }
            if (body.op === "webrtcConfig") {
                return { stunServers: (await readTrustedWebRtcConfig(context)).stunServers };
            }
            const instance = requireString(body.instance, "instance");
            if (body.op === "useRuntime") {
                return await scopeTracker.run(instance, ctxId, invocation.signal, (signal) =>
                    computer.useRuntime(
                        instance,
                        requireString(body.generation, "generation"),
                        signal,
                    ),
                );
            }
            if (body.op === "status") return await computer.status(instance);
            if (body.op === "windows" || body.op === "doctor") {
                const op = body.op;
                return await scopeTracker.run(
                    instance,
                    ctxId,
                    invocation.signal,
                    async (signal) => {
                        scopeTracker.attachSession(instance, instance, ctxId);
                        return await computer.invoke(instance, op, {}, { actor: "human", signal });
                    },
                );
            }
            if (body.op === "mode") {
                const mode = body.mode as ComputerControlMode;
                if (mode !== "shared" && mode !== "human" && mode !== "agent")
                    throw new Error("Invalid control mode.");
                return await computer.setControlMode(instance, mode, "human");
            }
            if (body.op === "input") {
                return await scopeTracker.run(
                    instance,
                    ctxId,
                    invocation.signal,
                    async (signal) => {
                        scopeTracker.attachSession(instance, instance, ctxId);
                        return await computer.input(instance, body.args, signal);
                    },
                );
            }
            if (body.op === "type") {
                return await scopeTracker.run(
                    instance,
                    ctxId,
                    invocation.signal,
                    async (signal) => {
                        scopeTracker.attachSession(instance, instance, ctxId);
                        return await computer.invoke(
                            instance,
                            "type",
                            { text: requireString(body.text, "text") },
                            { actor: "human", signal },
                        );
                    },
                );
            }
            if (body.op === "webrtcOffer") {
                const trusted = await readTrustedWebRtcConfig(context);
                const viewerId = requireString(body.viewerId, "viewerId");
                return await scopeTracker.run(
                    instance,
                    ctxId,
                    invocation.signal,
                    async (signal) => {
                        scopeTracker.attachSession(instance, instance, ctxId);
                        const answer = await computer.webrtcOffer(
                            instance,
                            {
                                sdp: requireString(body.sdp, "sdp"),
                                stunServers: trusted.stunServers,
                                viewerId,
                            },
                            signal,
                        );
                        const viewerKey = JSON.stringify([instance, viewerId]);
                        webrtcCleanups.get(viewerKey)?.();
                        webrtcCleanups.delete(viewerKey);
                        if (ctxId !== undefined) {
                            const untrack = scopeTracker.track(
                                instance,
                                ctxId,
                                async (_reason, sessionClosing) => {
                                    webrtcCleanups.delete(viewerKey);
                                    if (!sessionClosing)
                                        await computer
                                            .webrtcClose(instance, viewerId)
                                            .catch(() => undefined);
                                },
                            );
                            webrtcCleanups.set(viewerKey, untrack);
                        }
                        return answer;
                    },
                );
            }
            if (body.op === "webrtcClose") {
                const viewerId = requireString(body.viewerId, "viewerId");
                const viewerKey = JSON.stringify([instance, viewerId]);
                webrtcCleanups.get(viewerKey)?.();
                webrtcCleanups.delete(viewerKey);
                return await scopeTracker.run(instance, ctxId, invocation.signal, (signal) =>
                    computer.webrtcClose(instance, viewerId, signal),
                );
            }
            if (body.op === "actions") return await store.actions(instance);
            if (body.op === "close") {
                await computer.close(instance);
                scopeTracker.clearSession(instance);
                return null;
            }
            throw new Error(`Unknown Computer Viewer operation: ${String(body.op)}`);
        },
        async subscribe(
            stream: CodeObjectStream,
            input: ExtensionJsonValue,
            invocation: CodeObjectInvocationContext,
        ) {
            if (invocation.peer !== "web") throw new Error("Computer frame stream requires WebUI.");
            const ctxId = invocation.ctxId;
            const instance = requireString(payload(input).instance, "instance");
            await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, instance, ctxId);
                const session = await computer.session(instance, signal);
                for await (const frame of session.frames(signal)) await stream.write(frame);
            });
        },
    });
}

export async function deactivate(): Promise<void> {
    const computer = runtime;
    const scopeTracker = scopes;
    runtime = undefined;
    scopes = undefined;
    await scopeTracker?.retireInstance(undefined, new Error("Computer extension deactivated."));
    await computer?.retire();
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
    const computer = runtime;
    if (computer === undefined || scopes === undefined) return;
    await scopes.retireContext(
        event.instance,
        event.ctxId,
        new Error(`Context ${event.ctxId} was ${event.reason}.`),
        async (instance) => {
            await computer.close(instance);
        },
    );
}
