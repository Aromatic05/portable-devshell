import { resolve } from "node:path";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";
import type { ExtensionInstanceGenerationRetiredEvent } from "@portable-devshell/extension/instance";
import {
    extractGnuOptions,
    modelCommands,
    nativeCommands,
    parseGnuArgs,
    resolveCliInstance,
    type CliCommandResult,
} from "@portable-devshell/extension/cli";
import { objects as codeObjects, type CodeObjectBinding } from "@portable-devshell/extension/code";
import { routes, streams, type ControlRouteInvocationContext } from "@portable-devshell/extension/control";
import { provides as serviceProvides } from "@portable-devshell/extension/service";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";
import { BrowserRuntime, identity } from "./Browser.js";
import { createBrowserCodeObject } from "./BrowserCodeObject.js";
import { BrowserStore, type BrowserTarget } from "./Store.js";
import { parseSource } from "./Source.js";

type ContextCleanup = (reason: Error, sessionClosing: boolean) => Promise<void> | void;
const OWNER_HOLDER = Symbol("owner");
type SessionHolder = string | typeof OWNER_HOLDER;

class ContextScopeTracker {
    readonly #cleanups = new Map<string, { instance: string; entries: Set<ContextCleanup> }>();
    readonly #holders = new Map<string, { instance: string; holders: Set<SessionHolder> }>();

    #key(instance: string, ctxId: string): string {
        return JSON.stringify([instance, ctxId]);
    }

    track(instance: string, ctxId: string, cleanup: ContextCleanup): () => void {
        const key = this.#key(instance, ctxId);
        let bucket = this.#cleanups.get(key);
        if (bucket === undefined) {
            bucket = { entries: new Set(), instance };
            this.#cleanups.set(key, bucket);
        }
        bucket.entries.add(cleanup);
        return () => {
            bucket.entries.delete(cleanup);
            if (bucket.entries.size === 0 && this.#cleanups.get(key) === bucket) {
                this.#cleanups.delete(key);
            }
        };
    }

    async run<T>(
        instance: string,
        ctxId: string | undefined,
        parent: AbortSignal,
        operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
        if (ctxId === undefined) return await operation(parent);
        const controller = new AbortController();
        if (parent.aborted) {
            controller.abort(parent.reason);
            return await operation(controller.signal);
        }
        const onParentAbort = () => controller.abort(parent.reason);
        parent.addEventListener("abort", onParentAbort, { once: true });
        const untrack = this.track(instance, ctxId, (reason) => controller.abort(reason));
        try {
            return await operation(controller.signal);
        } finally {
            parent.removeEventListener("abort", onParentAbort);
            untrack();
        }
    }

    attachSession(sessionKey: string, instance: string, ctxId: string | undefined): void {
        let entry = this.#holders.get(sessionKey);
        if (entry === undefined) {
            entry = { holders: new Set(), instance };
            this.#holders.set(sessionKey, entry);
        }
        entry.holders.add(ctxId ?? OWNER_HOLDER);
    }

    clearSession(sessionKey: string): void {
        this.#holders.delete(sessionKey);
    }

    async retireContext(
        instance: string,
        ctxId: string,
        reason: Error,
        closeSession: (sessionKey: string) => Promise<void>,
    ): Promise<void> {
        const key = this.#key(instance, ctxId);
        const bucket = this.#cleanups.get(key);
        this.#cleanups.delete(key);
        if (bucket !== undefined) {
            await Promise.allSettled([...bucket.entries].map((cleanup) => cleanup(reason, false)));
        }
        const toClose: string[] = [];
        for (const [sessionKey, entry] of this.#holders) {
            if (entry.instance !== instance || !entry.holders.delete(ctxId)) continue;
            if (entry.holders.size === 0) {
                this.#holders.delete(sessionKey);
                toClose.push(sessionKey);
            }
        }
        if (toClose.length > 0) {
            await Promise.allSettled(toClose.map((sessionKey) => closeSession(sessionKey)));
        }
    }

    async retireInstance(instance: string | undefined, reason: Error): Promise<void> {
        const cleanups: ContextCleanup[] = [];
        for (const [key, bucket] of this.#cleanups) {
            if (instance === undefined || bucket.instance === instance) {
                this.#cleanups.delete(key);
                cleanups.push(...bucket.entries);
            }
        }
        for (const [sessionKey, entry] of this.#holders) {
            if (instance === undefined || entry.instance === instance) {
                this.#holders.delete(sessionKey);
            }
        }
        if (cleanups.length > 0) {
            await Promise.allSettled(cleanups.map((cleanup) => cleanup(reason, true)));
        }
    }
}

function routeCtxId(invocation: Pick<ControlRouteInvocationContext, "subject">): string | undefined {
    return invocation.subject?.kind === "context" && invocation.subject.id.length > 0
        ? invocation.subject.id
        : undefined;
}

async function runBrowserCommand(
    browser: BrowserRuntime,
    scopeTracker: ContextScopeTracker,
    target: BrowserTarget,
    argv: readonly string[],
    workspace: string | undefined,
    parentSignal: AbortSignal,
    ctxId: string | undefined,
): Promise<ExtensionJsonValue> {
    const key = identity(target);
    const cmd = argv[0];
    return await scopeTracker.run(target.instance, ctxId, parentSignal, async (signal) => {
        if (cmd === "open") {
            scopeTracker.attachSession(key, target.instance, ctxId);
        } else if (cmd !== undefined && cmd !== "help" && cmd !== "close" && cmd !== "profile" && cmd !== "files") {
            if (await browser.existing(target)) scopeTracker.attachSession(key, target.instance, ctxId);
        }
        const out = await browser.command(target, argv, workspace, signal);
        if (cmd === "close") scopeTracker.clearSession(key);
        return out;
    });
}

let runtime: BrowserRuntime | undefined;
let scopes: ContextScopeTracker | undefined;
const usage = [
    "devshell browser <command> [--instance <name>] [--profile <name>]",
    "  open [url] | close | profile list | profile create <name>",
    "  snapshot | click <ref> | fill <ref> <text> | goto <url> | screenshot | ...",
    "  files list | files export <file> <workspace-relative-path>",
    "  credential list",
    "User commands:",
    "  runtime prepare [--instance <name>]  (download Playwright + Chromium on demand)",
    "  runtime install [instance] <runtime-directory-or-tar.gz>",
    "  runtime list [--instance <name>] | runtime use [instance] <generation>",
    "  profile source [managed | extension <channel> [profile-directory]]",
    "  profile delete | credential import <dotenv-file> | credential clear",
    "Options may appear before or after the subcommand (GNU getopt style). Omit --instance to use the default/local instance.",
    "Open Browser from the DevShell WebUI for human control and profile management.",
].join("\n");

const GLOBAL_OPTIONS = {
    help: { short: "h", type: "boolean" as const },
    instance: { short: "i", type: "string" as const },
    profile: { short: "p", type: "string" as const },
} as const;

function resolveTarget(
    options: {
        availableInstances?: readonly string[];
        boundInstance?: string;
        defaultInstance?: string;
        flagInstance?: string;
        invalidDefaultInstance?: string;
        profile?: string;
    },
): BrowserTarget {
    const instance = resolveCliInstance({
        availableInstances: options.availableInstances,
        boundInstance: options.boundInstance,
        command: "browser",
        defaultInstance: options.defaultInstance,
        flag: options.flagInstance,
        invalidDefaultInstance: options.invalidDefaultInstance,
    });
    const profile = options.profile?.trim() || "default";
    if (options.profile !== undefined && options.profile.trim().length === 0) {
        throw new Error("Specify --profile <name>.");
    }
    const target = { instance, profile };
    identity(target);
    return target;
}

function result(value: ExtensionJsonValue): CliCommandResult {
    return typeof value === "string" ? { kind: "text", text: value } : { kind: "json", value };
}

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
    const browser = runtime = new BrowserRuntime(context, store);
    const scopeTracker = scopes = new ContextScopeTracker();
    context.register(nativeCommands, "browser", async (args, invocation) => {
        if (!invocation.localOwner) throw new Error("Browser management requires the local Control owner.");
        const { rest: argv, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
        if (global.help === true || argv.length === 0 || argv[0] === "help") return result(usage);
        if (argv[0] === "runtime") {
            const action = argv[1];
            const parsed = parseGnuArgs(argv.slice(2), {});
            if (action === "list") {
                if (parsed.positionals.length > 0) {
                    throw new Error("Usage: devshell browser runtime list [--instance <name>]");
                }
                const runtimes = await store.runtimes();
                return result(
                    global.instance === undefined
                        ? runtimes
                        : runtimes.filter((entry) => entry.instance === global.instance),
                );
            }
            if (action === "install") {
                let targetInstance: string;
                let directoryArg: string;
                if (parsed.positionals.length === 2 && global.instance === undefined) {
                    targetInstance = parsed.positionals[0]!;
                    directoryArg = parsed.positionals[1]!;
                } else if (parsed.positionals.length === 1) {
                    targetInstance = resolveCliInstance({
                        availableInstances: invocation.availableInstances,
                        command: "browser",
                        defaultInstance: invocation.defaultInstance,
                        flag: global.instance,
                        invalidDefaultInstance: invocation.invalidDefaultInstance,
                    });
                    directoryArg = parsed.positionals[0]!;
                } else {
                    throw new Error("Usage: devshell browser runtime install [instance] <directory>");
                }
                return result(
                    await browser.install(
                        targetInstance,
                        resolve(invocation.workingDirectory ?? ".", directoryArg),
                        invocation.signal,
                    ),
                );
            }
            if (action === "use") {
                let targetInstance: string;
                let generation: string;
                if (parsed.positionals.length === 2 && global.instance === undefined) {
                    targetInstance = parsed.positionals[0]!;
                    generation = parsed.positionals[1]!;
                } else if (parsed.positionals.length === 1) {
                    targetInstance = resolveCliInstance({
                        availableInstances: invocation.availableInstances,
                        command: "browser",
                        defaultInstance: invocation.defaultInstance,
                        flag: global.instance,
                        invalidDefaultInstance: invocation.invalidDefaultInstance,
                    });
                    generation = parsed.positionals[0]!;
                } else {
                    throw new Error("Usage: devshell browser runtime use [instance] <generation>");
                }
                return result(await browser.useRuntime(targetInstance, generation, invocation.signal));
            }
            throw new Error(
                "Usage: devshell browser runtime <install [instance] <dir> | list [--instance <name>] | use [instance] <generation>>",
            );
        }
        const target = resolveTarget({
            availableInstances: invocation.availableInstances,
            defaultInstance: invocation.defaultInstance,
            flagInstance: global.instance,
            invalidDefaultInstance: invocation.invalidDefaultInstance,
            profile: global.profile,
        });
        if (argv[0] === "profile" && argv[1] === "source" && argv.length > 2) {
            if (argv[2] === "managed" && argv.length === 3)
                return result(await browser.configureSource(target, { kind: "managed" }));
            if (argv[2] === "extension" && (argv.length === 4 || argv.length === 5))
                return result(await browser.configureSource(target, parseSource({
                    kind: "extension", channel: argv[3], profileDirectory: argv[4],
                })));
            throw new Error("Usage: profile source [managed | extension <channel> [profile-directory]]");
        }
        if (argv[0] === "profile" && argv[1] === "delete" && argv.length === 2) {
            await browser.removeProfile(target);
            scopeTracker.clearSession(identity(target));
            return result("Profile deleted.");
        }
        if (argv[0] === "credential") {
            identity(target);
            if (argv[1] === "list" && argv.length === 2) return result(await browser.credentials.names(target));
            if (argv[1] === "import" && argv.length === 3) {
                return result(await browser.credentials.import(target, resolve(invocation.workingDirectory ?? ".", argv[2]!)));
            }
            if (argv[1] === "clear" && argv.length === 2) {
                await browser.credentials.clear(target);
                return result("Credentials cleared.");
            }
            throw new Error("Usage: credential list | import <dotenv file> | clear");
        }
        return result(await runBrowserCommand(browser, scopeTracker, target, [...argv], undefined, invocation.signal, undefined));
    });
    context.register(modelCommands, "browser", async (args, invocation) => {
        const { rest: argv, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
        if (global.help === true || argv.length === 0 || argv[0] === "help") return result(usage);
        const target = resolveTarget({
            boundInstance: invocation.instance,
            flagInstance: global.instance,
            profile: global.profile,
        });
        if (argv[0] === "runtime") throw new Error("Browser runtime management requires the local Control owner.");
        if (argv[0] === "credential" && argv[1] === "list" && argv.length === 2) return result(await browser.credentials.names(target));
        if (argv[0] === "credential") throw new Error("Credential management requires the local Control owner.");
        if (argv[0] === "profile" && argv[1] === "delete") throw new Error("Profile deletion requires the user.");
        return result(await runBrowserCommand(browser, scopeTracker, target, [...argv], invocation.workspace, invocation.signal, invocation.ctxId));
    });
    const baseCodeObject = createBrowserCodeObject(browser);
    const handleMeta = new Map<string, { target: BrowserTarget; untrack?: () => void }>();
    const codeObject: CodeObjectBinding = Object.freeze<CodeObjectBinding>({
        invoke: async (method, input, inv) => {
            const instance = typeof inv.instance === "string" && inv.instance.length > 0 ? inv.instance : undefined;
            if (instance === undefined) return await baseCodeObject.invoke(method, input, inv);
            const args = input !== null && typeof input === "object" && !Array.isArray(input)
                ? input as Record<string, ExtensionJsonValue>
                : {};
            const hasValidProfile = args.profile === undefined || (typeof args.profile === "string" && args.profile.length > 0);
            const profile = typeof args.profile === "string" && args.profile.length > 0 ? args.profile : "default";
            const target: BrowserTarget = { instance, profile };
            return await scopeTracker.run(instance, inv.ctxId, inv.signal, async (signal) => {
                if (hasValidProfile && method === "open") {
                    scopeTracker.attachSession(identity(target), instance, inv.ctxId);
                } else if (
                    hasValidProfile &&
                    method !== "profiles" &&
                    method !== "createProfile" &&
                    method !== "close" &&
                    method !== "source" &&
                    method !== "credentials" &&
                    method !== "files"
                ) {
                    if (await browser.existing(target)) scopeTracker.attachSession(identity(target), instance, inv.ctxId);
                }
                const out = await baseCodeObject.invoke(method, input, { ...inv, signal });
                if (hasValidProfile && method === "close") scopeTracker.clearSession(identity(target));
                return out;
            });
        },
        openHandle: (targetInput, inv) => {
            const handleId = baseCodeObject.openHandle!(targetInput, inv) as string;
            const instance = inv.instance!;
            const profile = typeof targetInput === "string"
                ? targetInput
                : (typeof targetInput === "object" && targetInput !== null && !Array.isArray(targetInput) && typeof targetInput.profile === "string"
                    ? targetInput.profile
                    : "default");
            const target: BrowserTarget = { instance, profile };
            const untrack = inv.ctxId === undefined
                ? undefined
                : scopeTracker.track(instance, inv.ctxId, () => {
                    handleMeta.delete(handleId);
                    baseCodeObject.closeHandle?.(handleId);
                });
            handleMeta.set(handleId, { target, ...(untrack === undefined ? {} : { untrack }) });
            return handleId;
        },
        invokeHandle: async (handleId, method, input, inv) => {
            const meta = handleMeta.get(handleId);
            const instance = meta?.target.instance ?? (typeof inv.instance === "string" && inv.instance.length > 0 ? inv.instance : undefined);
            if (instance === undefined) return await baseCodeObject.invokeHandle!(handleId, method, input, inv);
            return await scopeTracker.run(instance, inv.ctxId, inv.signal, async (signal) => {
                if (meta !== undefined) {
                    if (method === "open") {
                        scopeTracker.attachSession(identity(meta.target), instance, inv.ctxId);
                    } else if (method !== "close" && method !== "source" && method !== "credentials" && method !== "files") {
                        if (await browser.existing(meta.target)) scopeTracker.attachSession(identity(meta.target), instance, inv.ctxId);
                    }
                }
                const out = await baseCodeObject.invokeHandle!(handleId, method, input, { ...inv, signal });
                if (method === "close" && meta !== undefined) scopeTracker.clearSession(identity(meta.target));
                return out;
            });
        },
        closeHandle: (handleId) => {
            const meta = handleMeta.get(handleId);
            handleMeta.delete(handleId);
            meta?.untrack?.();
            baseCodeObject.closeHandle?.(handleId);
        },
    });
    context.register(codeObjects, "browser", codeObject);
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
            return instances.filter(instance => instance.enabled).map(instance => ({
                instance: instance.name, ready: instance.snapshot?.ready ?? false,
                installed: runtimes.some(runtime => runtime.instance === instance.name),
            }));
        }
        if (body.op === "bundles") {
            const assets = requireCapability(context.capabilities.assets, "assets");
            return (await assets.listBundles()).map(bundle => bundle.generation);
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
        if (body.op === "credentials-clear") { await browser.credentials.clear(target); return null; }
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
            return await runBrowserCommand(browser, scopeTracker, target, body.args.map(string), undefined, invocation.signal, ctxId);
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
    if (browser !== undefined) { await browser.retire(); await browser.store.close(); }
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
