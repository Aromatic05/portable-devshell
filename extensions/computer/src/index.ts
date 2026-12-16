import { readFile } from "node:fs/promises";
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
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";
import { ComputerRuntime } from "./Computer.js";
import { createComputerCodeObject } from "./ComputerCodeObject.js";
import { runComputerScript } from "./ComputerScriptRunner.js";
import { ComputerStore, type ComputerControlMode } from "./Store.js";

const DEFAULT_WEBRTC_STUN_SERVERS = ["stun:stun.cloudflare.com:3478"];

async function readTrustedWebRtcConfig(context: ExtensionContext): Promise<{
    advertiseIps: string[];
    stunServers: string[];
}> {
    const coreConfig = context.capabilities.configCore;
    let stunServers: string[] = [];
    let advertiseIps: string[] = [];
    if (coreConfig !== undefined) {
        try {
            const rawStun = await coreConfig.get("network.stunServers");
            if (Array.isArray(rawStun)) {
                stunServers = rawStun.filter(
                    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
                );
            }
        } catch {
            // Fall back to default STUN when core config is unavailable.
        }
        try {
            const rawAdvertise = await coreConfig.get("network.advertisePorts");
            if (Array.isArray(rawAdvertise)) {
                advertiseIps = rawAdvertise.filter(
                    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
                );
            }
        } catch {
            // Optional network.advertisePorts.
        }
    }
    return {
        advertiseIps,
        stunServers: stunServers.length > 0 ? stunServers : [...DEFAULT_WEBRTC_STUN_SERVERS],
    };
}

type ContextCleanup = (reason: Error, sessionClosing: boolean) => Promise<void> | void;
const OWNER_HOLDER = Symbol("owner");
type SessionHolder = string | typeof OWNER_HOLDER;

class ContextScopeTracker {
    readonly #cleanups = new Map<string, { instance: string; entries: Set<ContextCleanup> }>();
    readonly #holders = new Map<string, Set<SessionHolder>>();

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

    attachSession(instance: string, ctxId: string | undefined): void {
        let holders = this.#holders.get(instance);
        if (holders === undefined) {
            holders = new Set();
            this.#holders.set(instance, holders);
        }
        holders.add(ctxId ?? OWNER_HOLDER);
    }

    clearSession(instance: string): void {
        this.#holders.delete(instance);
    }

    async retireContext(
        instance: string,
        ctxId: string,
        reason: Error,
        closeSession: (instance: string) => Promise<void>,
    ): Promise<void> {
        const key = this.#key(instance, ctxId);
        const bucket = this.#cleanups.get(key);
        this.#cleanups.delete(key);
        if (bucket !== undefined) {
            await Promise.allSettled([...bucket.entries].map((cleanup) => cleanup(reason, false)));
        }
        const holders = this.#holders.get(instance);
        if (holders !== undefined && holders.delete(ctxId) && holders.size === 0) {
            this.#holders.delete(instance);
            await closeSession(instance);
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
        if (instance === undefined) {
            this.#holders.clear();
        } else {
            this.#holders.delete(instance);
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

let runtime: ComputerRuntime | undefined;
let scopes: ContextScopeTracker | undefined;

const usage = [
    "devshell computer <command> [--instance <name>] [options]",
    "  run <js-source | --file <path>>         Run JS with injected `computer` object",
    "  doctor | displays | windows | status    Inspect desktop & readiness",
    "  observe [--window <id>]                 Read accessibility tree (AT-SPI2 / AXUIElement)",
    "  act <ref> <action> [--value <v>] [--revision <n>]",
    "  click (<ref> | <x> <y>) [--button left|middle|right] [--revision <n>]",
    "  type <text> [--ref <ref>] [--submit] [--revision <n>]",
    "  key <combo> [--revision <n>]",
    "  focus <windowId>",
    "  screenshot [--window <id>] [--out <workspace-relative-path>]",
    "User commands (local Control owner):",
    "  runtime install [instance] <directory> | runtime list [--instance <name>] | runtime use [instance] <generation>",
    "  takeover | release | mode <shared|human|agent> | close",
    "Options may appear before or after the subcommand (GNU getopt style). Omit --instance to use the default/local instance.",
].join("\n");

const GLOBAL_OPTIONS = {
    help: { short: "h", type: "boolean" as const },
    instance: { short: "i", type: "string" as const },
} as const;

function result(value: ExtensionJsonValue): CliCommandResult {
    return typeof value === "string" ? { kind: "text", text: value } : { kind: "json", value };
}

function requireCapability<T>(capability: T | undefined, name: string): T {
    if (capability === undefined) {
        throw new Error(`Computer extension requires the "${name}" capability.`);
    }
    return capability;
}

function payload(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid Computer request.");
    }
    return value as Record<string, ExtensionJsonValue>;
}

function requireString(value: ExtensionJsonValue | undefined, label: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Expected non-empty string for ${label}.`);
    }
    return value;
}

function optionalInt(raw: string | undefined, key: string): number | undefined {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error(`Flag --${key} must be an integer.`);
    return n;
}

async function dispatchCliOperation(
    computer: ComputerRuntime,
    codeObject: ReturnType<typeof createComputerCodeObject>,
    instance: string,
    argv: readonly string[],
    options: {
        actor: "model" | "cli";
        requestId: string;
        signal: AbortSignal;
        workingDirectory?: string;
        workspace?: string;
    },
): Promise<ExtensionJsonValue> {
    const sub = argv[0];
    if (sub === undefined || sub === "help") return usage;
    const rest = argv.slice(1);

    switch (sub) {
        case "run": {
            const { positionals, values } = parseGnuArgs(rest, {
                file: { short: "f", type: "string" },
            });
            let source: string;
            if (values.file !== undefined) {
                const filePath = resolve(options.workingDirectory ?? ".", values.file);
                source = await readFile(filePath, "utf8");
            } else if (positionals.length > 0) {
                source = positionals.join(" ");
            } else {
                throw new Error('Usage: devshell computer run "<js>" | run --file <path>');
            }
            const ran = await runComputerScript({
                actor: options.actor,
                binding: codeObject,
                instance,
                requestId: options.requestId,
                signal: options.signal,
                source,
                ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
            });
            return { logs: ran.logs, value: ran.value };
        }
        case "doctor":
        case "displays":
        case "status": {
            const parsed = parseGnuArgs(rest, {});
            if (parsed.positionals.length > 0) {
                throw new Error(`Usage: devshell computer ${sub} [--instance <name>]`);
            }
            return await computer.invoke(instance, sub, {}, options);
        }
        case "windows": {
            const { positionals, values } = parseGnuArgs(rest, {
                app: { type: "string" },
                title: { type: "string" },
            });
            if (positionals.length > 0) {
                throw new Error("Usage: devshell computer windows [--app <id>] [--title <text>]");
            }
            return await computer.invoke(
                instance,
                "windows",
                {
                    ...(values.app === undefined ? {} : { appId: values.app }),
                    ...(values.title === undefined ? {} : { title: values.title }),
                },
                options,
            );
        }
        case "focus": {
            const { positionals, values } = parseGnuArgs(rest, {
                window: { type: "string" },
            });
            const target = positionals[0] ?? values.window;
            if (!target) throw new Error("Usage: devshell computer focus <windowId>");
            return await computer.invoke(instance, "focus", { windowId: target }, options);
        }
        case "observe": {
            const { positionals, values } = parseGnuArgs(rest, {
                depth: { type: "string" },
                window: { type: "string" },
            });
            if (positionals.length > 0) {
                throw new Error("Usage: devshell computer observe [--window <id>] [--depth <n>]");
            }
            const maxDepth = optionalInt(values.depth, "depth");
            return await computer.invoke(
                instance,
                "observe",
                {
                    ...(values.window === undefined ? { focused: true } : { windowId: values.window }),
                    ...(maxDepth === undefined ? {} : { maxDepth }),
                },
                options,
            );
        }
        case "act": {
            const { positionals, values } = parseGnuArgs(rest, {
                revision: { type: "string" },
                value: { type: "string" },
                window: { type: "string" },
            });
            const [ref, action] = positionals;
            if (!ref || !action) {
                throw new Error("Usage: devshell computer act <ref> <action> [--value <v>] [--revision <n>]");
            }
            const expectedRevision = optionalInt(values.revision, "revision");
            return await computer.invoke(
                instance,
                "act",
                {
                    action,
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ref,
                    ...(values.value === undefined ? {} : { value: values.value }),
                    ...(values.window === undefined ? {} : { windowId: values.window }),
                },
                options,
            );
        }
        case "click": {
            const { positionals, values } = parseGnuArgs(rest, {
                button: { type: "string" },
                revision: { type: "string" },
                window: { type: "string" },
            });
            const expectedRevision = optionalInt(values.revision, "revision");
            const args: Record<string, ExtensionJsonValue> = {
                ...(values.button === undefined ? {} : { button: values.button }),
                ...(expectedRevision === undefined ? {} : { expectedRevision }),
                ...(values.window === undefined ? {} : { windowId: values.window }),
            };
            if (positionals.length === 1) {
                args.ref = positionals[0]!;
            } else if (positionals.length === 2) {
                args.x = Number(positionals[0]);
                args.y = Number(positionals[1]);
                if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) {
                    throw new Error("Click coordinates must be finite numbers.");
                }
            } else {
                throw new Error("Usage: devshell computer click (<ref> | <x> <y>)");
            }
            return await computer.invoke(instance, "click", args, options);
        }
        case "type": {
            const { positionals, values } = parseGnuArgs(rest, {
                ref: { type: "string" },
                revision: { type: "string" },
                submit: { type: "boolean" },
                window: { type: "string" },
            });
            const text = positionals.join(" ");
            if (text.length === 0) throw new Error("Usage: devshell computer type <text>");
            const expectedRevision = optionalInt(values.revision, "revision");
            return await computer.invoke(
                instance,
                "type",
                {
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ...(values.ref === undefined ? {} : { ref: values.ref }),
                    ...(values.submit === true ? { submit: true } : {}),
                    text,
                    ...(values.window === undefined ? {} : { windowId: values.window }),
                },
                options,
            );
        }
        case "key": {
            const { positionals, values } = parseGnuArgs(rest, {
                revision: { type: "string" },
                window: { type: "string" },
            });
            const combo = positionals[0];
            if (!combo) throw new Error("Usage: devshell computer key <combo>");
            const expectedRevision = optionalInt(values.revision, "revision");
            return await computer.invoke(
                instance,
                "key",
                {
                    combo,
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ...(values.window === undefined ? {} : { windowId: values.window }),
                },
                options,
            );
        }
        case "screenshot": {
            const { positionals, values } = parseGnuArgs(rest, {
                out: { type: "string" },
                window: { type: "string" },
            });
            if (positionals.length > 0) {
                throw new Error(
                    "Usage: devshell computer screenshot [--window <id>] [--out <workspace-relative-path>]",
                );
            }
            return await computer.invoke(
                instance,
                "screenshot",
                {
                    ...(values.out === undefined ? {} : { out: values.out }),
                    ...(values.window === undefined ? {} : { windowId: values.window }),
                },
                options,
            );
        }
        default:
            throw new Error(`Unknown computer command "${sub}".\n\n${usage}`);
    }
}

export async function activate(context: ExtensionContext): Promise<void> {
    const database = requireCapability(context.capabilities.database, "database");
    const store = new ComputerStore(await database.open("computer"));
    await store.initialize();
    const computer = (runtime = new ComputerRuntime(context, store));
    const scopeTracker = (scopes = new ContextScopeTracker());
    const baseCodeObject = createComputerCodeObject(computer);
    const handleMeta = new Map<string, { instance: string; untrack?: () => void }>();
    const webrtcCleanups = new Map<string, () => void>();
    const codeObject: CodeObjectBinding = Object.freeze<CodeObjectBinding>({
        invoke: async (method, input, inv) => {
            const instance = typeof inv.instance === "string" && inv.instance.length > 0 ? inv.instance : undefined;
            if (instance === undefined) return await baseCodeObject.invoke(method, input, inv);
            return await scopeTracker.run(instance, inv.ctxId, inv.signal, async (signal) => {
                if (method !== "status") scopeTracker.attachSession(instance, inv.ctxId);
                return await baseCodeObject.invoke(method, input, { ...inv, signal });
            });
        },
        openHandle: (target, inv) => {
            const handleId = baseCodeObject.openHandle!(target, inv) as string;
            const instance = inv.instance!;
            const untrack = inv.ctxId === undefined
                ? undefined
                : scopeTracker.track(instance, inv.ctxId, () => {
                    handleMeta.delete(handleId);
                    baseCodeObject.closeHandle?.(handleId);
                });
            handleMeta.set(handleId, { instance, ...(untrack === undefined ? {} : { untrack }) });
            return handleId;
        },
        invokeHandle: async (handleId, method, input, inv) => {
            const meta = handleMeta.get(handleId);
            const instance = meta?.instance ?? (typeof inv.instance === "string" && inv.instance.length > 0 ? inv.instance : undefined);
            if (instance === undefined) return await baseCodeObject.invokeHandle!(handleId, method, input, inv);
            return await scopeTracker.run(instance, inv.ctxId, inv.signal, async (signal) => {
                scopeTracker.attachSession(instance, inv.ctxId);
                return await baseCodeObject.invokeHandle!(handleId, method, input, { ...inv, signal });
            });
        },
        closeHandle: (handleId) => {
            const meta = handleMeta.get(handleId);
            handleMeta.delete(handleId);
            meta?.untrack?.();
            baseCodeObject.closeHandle?.(handleId);
        },
    });

    context.register(nativeCommands, "computer", async (args, invocation) => {
        if (!invocation.localOwner) {
            throw new Error("Computer management requires the local Control owner.");
        }
        const { rest: argv, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
        if (global.help === true || argv.length === 0 || argv[0] === "help") {
            return result(usage);
        }
        if (argv[0] === "runtime") {
            const action = argv[1];
            const parsed = parseGnuArgs(argv.slice(2), {});
            if (action === "list") {
                if (parsed.positionals.length > 0) {
                    throw new Error("Usage: devshell computer runtime list [--instance <name>]");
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
                        command: "computer",
                        defaultInstance: invocation.defaultInstance,
                        flag: global.instance,
                        invalidDefaultInstance: invocation.invalidDefaultInstance,
                    });
                    directoryArg = parsed.positionals[0]!;
                } else {
                    throw new Error(
                        "Usage: devshell computer runtime install [instance] <directory>",
                    );
                }
                return result(
                    await computer.install(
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
                        command: "computer",
                        defaultInstance: invocation.defaultInstance,
                        flag: global.instance,
                        invalidDefaultInstance: invocation.invalidDefaultInstance,
                    });
                    generation = parsed.positionals[0]!;
                } else {
                    throw new Error(
                        "Usage: devshell computer runtime use [instance] <generation>",
                    );
                }
                return result(
                    await computer.useRuntime(targetInstance, generation, invocation.signal),
                );
            }
            throw new Error(
                "Usage: devshell computer runtime <install [instance] <dir> | list [--instance <name>] | use [instance] <generation>>",
            );
        }
        const instance = resolveCliInstance({
            availableInstances: invocation.availableInstances,
            command: "computer",
            defaultInstance: invocation.defaultInstance,
            flag: global.instance,
            invalidDefaultInstance: invocation.invalidDefaultInstance,
        });
        if (argv[0] === "takeover") {
            return result(await computer.setControlMode(instance, "human", "cli"));
        }
        if (argv[0] === "release") {
            return result(await computer.setControlMode(instance, "shared", "cli"));
        }
        if (argv[0] === "mode") {
            const next = argv[1];
            if (next !== "shared" && next !== "human" && next !== "agent") {
                throw new Error(
                    "Usage: devshell computer mode <shared|human|agent> [--instance <name>]",
                );
            }
            return result(await computer.setControlMode(instance, next, "cli"));
        }
        if (argv[0] === "close") {
            await computer.close(instance);
            scopeTracker.clearSession(instance);
            return result({ closed: true, instance });
        }
        if (argv[0] !== undefined && argv[0] !== "help" && argv[0] !== "status") {
            scopeTracker.attachSession(instance, undefined);
        }
        return result(
            await dispatchCliOperation(computer, baseCodeObject, instance, [...argv], {
                actor: "cli",
                requestId: invocation.requestId,
                signal: invocation.signal,
                ...(invocation.workingDirectory === undefined
                    ? {}
                    : { workingDirectory: invocation.workingDirectory }),
            }),
        );
    });

    context.register(modelCommands, "computer", async (args, invocation) => {
        const { rest: argv, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
        if (global.help === true || argv.length === 0 || argv[0] === "help") {
            return result(usage);
        }
        const instance = resolveCliInstance({
            boundInstance: invocation.instance,
            command: "computer",
            flag: global.instance,
        });
        if (
            argv[0] === "runtime" ||
            argv[0] === "takeover" ||
            argv[0] === "release" ||
            argv[0] === "mode" ||
            argv[0] === "close"
        ) {
            throw new Error("Computer runtime and control-mode management require the user.");
        }
        return result(
            await scopeTracker.run(instance, invocation.ctxId, invocation.signal, async (signal) => {
                if (argv[0] !== undefined && argv[0] !== "help" && argv[0] !== "status") {
                    scopeTracker.attachSession(instance, invocation.ctxId);
                }
                return await dispatchCliOperation(computer, baseCodeObject, instance, [...argv], {
                    actor: "model",
                    requestId: invocation.requestId,
                    signal,
                    ...(invocation.workspace === undefined ? {} : { workspace: invocation.workspace }),
                });
            }),
        );
    });

    context.register(codeObjects, "computer", codeObject);
    context.register(applications, "computer", { source: { kind: "files", directory: "web" } });
    context.register(skillEntries, "devshell-computer", { directory: "skills/devshell-computer" });

    context.register(routes, "computer-request", async (request, invocation) => {
        if (invocation.peer !== "web") {
            throw new Error("Computer Viewer requests require WebUI.");
        }
        const ctxId = routeCtxId(invocation);
        const body = payload(request.payload);
        if (body.op === "runtimes") {
            const instanceObserve = requireCapability(
                context.capabilities.instanceObserve,
                "instanceObserve",
            );
            const runtimes = await store.runtimes();
            const instances = await instanceObserve.list();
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
            const net = await readTrustedWebRtcConfig(context);
            return { stunServers: net.stunServers };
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
        if (body.op === "windows") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, ctxId);
                return await computer.invoke(instance, "windows", {}, {
                    actor: "human",
                    signal,
                });
            });
        }
        if (body.op === "doctor") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, ctxId);
                return await computer.invoke(instance, "doctor", {}, {
                    actor: "human",
                    signal,
                });
            });
        }
        if (body.op === "mode") {
            const mode = body.mode as ComputerControlMode;
            if (mode !== "shared" && mode !== "human" && mode !== "agent") {
                throw new Error("Invalid control mode.");
            }
            return await computer.setControlMode(instance, mode, "human");
        }
        if (body.op === "input") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, ctxId);
                return await computer.input(instance, body.args, signal);
            });
        }
        if (body.op === "type") {
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, ctxId);
                return await computer.invoke(
                    instance,
                    "type",
                    { text: requireString(body.text, "text") },
                    { actor: "human", signal },
                );
            });
        }
        if (body.op === "webrtcOffer") {
            const trusted = await readTrustedWebRtcConfig(context);
            const viewerId = requireString(body.viewerId, "viewerId");
            return await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
                scopeTracker.attachSession(instance, ctxId);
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
                    const untrack = scopeTracker.track(instance, ctxId, async (_reason, sessionClosing) => {
                        webrtcCleanups.delete(viewerKey);
                        if (!sessionClosing) {
                            await computer.webrtcClose(instance, viewerId).catch(() => undefined);
                        }
                    });
                    webrtcCleanups.set(viewerKey, untrack);
                }
                return answer;
            });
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
        if (body.op === "actions") {
            return await store.actions(instance);
        }
        if (body.op === "close") {
            await computer.close(instance);
            scopeTracker.clearSession(instance);
            return null;
        }
        throw new Error(`Unknown Computer Viewer operation: ${String(body.op)}`);
    });

    context.register(streams, "computer-frames", async (stream, request, invocation) => {
        if (invocation.peer !== "web") {
            throw new Error("Computer frame stream requires WebUI.");
        }
        const ctxId = routeCtxId(invocation);
        const body = payload(request.payload);
        const instance = requireString(body.instance, "instance");
        await scopeTracker.run(instance, ctxId, invocation.signal, async (signal) => {
            scopeTracker.attachSession(instance, ctxId);
            const session = await computer.session(instance, signal);
            for await (const frame of session.frames(signal)) {
                await stream.write(frame);
            }
        });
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
