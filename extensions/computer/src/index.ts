import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import {
    modelCommands,
    nativeCommands,
    type CliCommandResult,
} from "@portable-devshell/extension/cli";
import { objects as codeObjects } from "@portable-devshell/extension/code";
import { routes, streams } from "@portable-devshell/extension/control";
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

let runtime: ComputerRuntime | undefined;

const usage = [
    "devshell computer [--instance <name>] <command>",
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
    "  runtime install <instance> <directory> | runtime list | runtime use <instance> <generation>",
    "  takeover | release | mode <shared|human|agent> | close",
].join("\n");

function isHelp(args: readonly string[]): boolean {
    return args.length === 0 || (args.length === 1 && ["help", "--help", "-h"].includes(args[0]!));
}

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

function parseLeadingInstance(
    args: readonly string[],
    boundInstance?: string,
): { instance: string; argv: string[] } {
    const argv = [...args];
    let instance = boundInstance;
    let seen = false;
    while (argv.length > 0) {
        const flag = argv[0]!;
        if (flag === "--instance" || flag.startsWith("--instance=")) {
            if (boundInstance !== undefined) {
                throw new Error("The model computer command binds to its current instance; omit --instance.");
            }
            if (seen) throw new Error("Duplicate --instance flag.");
            seen = true;
            argv.shift();
            instance = flag === "--instance" ? argv.shift() : flag.slice("--instance=".length);
            if (!instance) throw new Error("Specify --instance <name>.");
            continue;
        }
        break;
    }
    if (!instance) throw new Error("Specify --instance <name>.");
    return { argv, instance };
}

function parseFlags(args: readonly string[]): {
    flags: Record<string, string | boolean>;
    positionals: string[];
} {
    const flags: Record<string, string | boolean> = {};
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const token = args[i]!;
        if (!token.startsWith("--") || token.length <= 2) {
            positionals.push(token);
            continue;
        }
        const eq = token.indexOf("=");
        if (eq !== -1) {
            flags[token.slice(2, eq)] = token.slice(eq + 1);
            continue;
        }
        const key = token.slice(2);
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) {
            flags[key] = true;
        } else {
            flags[key] = next;
            i++;
        }
    }
    return { flags, positionals };
}

function optionalIntFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
    const raw = flags[key];
    if (raw === undefined || typeof raw === "boolean") return undefined;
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
    const { flags, positionals } = parseFlags(argv.slice(1));
    const expectedRevision = optionalIntFlag(flags, "revision");
    const windowId = typeof flags.window === "string" ? flags.window : undefined;

    switch (sub) {
        case "run": {
            let source: string;
            if (typeof flags.file === "string") {
                const filePath = resolve(options.workingDirectory ?? ".", flags.file);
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
        case "status":
            return await computer.invoke(instance, sub, {}, options);
        case "windows":
            return await computer.invoke(
                instance,
                "windows",
                {
                    ...(typeof flags.app === "string" ? { appId: flags.app } : {}),
                    ...(typeof flags.title === "string" ? { title: flags.title } : {}),
                },
                options,
            );
        case "focus": {
            const target = positionals[0] ?? windowId;
            if (!target) throw new Error("Usage: devshell computer focus <windowId>");
            return await computer.invoke(instance, "focus", { windowId: target }, options);
        }
        case "observe":
            return await computer.invoke(
                instance,
                "observe",
                {
                    ...(windowId === undefined ? { focused: true } : { windowId }),
                    ...(optionalIntFlag(flags, "depth") === undefined
                        ? {}
                        : { maxDepth: optionalIntFlag(flags, "depth")! }),
                },
                options,
            );
        case "act": {
            const [ref, action] = positionals;
            if (!ref || !action) {
                throw new Error("Usage: devshell computer act <ref> <action> [--value <v>] [--revision <n>]");
            }
            return await computer.invoke(
                instance,
                "act",
                {
                    action,
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ref,
                    ...(typeof flags.value === "string" ? { value: flags.value } : {}),
                    ...(windowId === undefined ? {} : { windowId }),
                },
                options,
            );
        }
        case "click": {
            const args: Record<string, ExtensionJsonValue> = {
                ...(typeof flags.button === "string" ? { button: flags.button } : {}),
                ...(expectedRevision === undefined ? {} : { expectedRevision }),
                ...(windowId === undefined ? {} : { windowId }),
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
            const text = positionals.join(" ");
            if (text.length === 0) throw new Error("Usage: devshell computer type <text>");
            return await computer.invoke(
                instance,
                "type",
                {
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ...(typeof flags.ref === "string" ? { ref: flags.ref } : {}),
                    ...(flags.submit === true ? { submit: true } : {}),
                    text,
                    ...(windowId === undefined ? {} : { windowId }),
                },
                options,
            );
        }
        case "key": {
            const combo = positionals[0];
            if (!combo) throw new Error("Usage: devshell computer key <combo>");
            return await computer.invoke(
                instance,
                "key",
                {
                    combo,
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ...(windowId === undefined ? {} : { windowId }),
                },
                options,
            );
        }
        case "screenshot":
            return await computer.invoke(
                instance,
                "screenshot",
                {
                    ...(typeof flags.out === "string" ? { out: flags.out } : {}),
                    ...(windowId === undefined ? {} : { windowId }),
                },
                options,
            );
        default:
            throw new Error(`Unknown computer command "${sub}".\n\n${usage}`);
    }
}

export async function activate(context: ExtensionContext): Promise<void> {
    const database = requireCapability(context.capabilities.database, "database");
    const store = new ComputerStore(await database.open("computer"));
    await store.initialize();
    const computer = (runtime = new ComputerRuntime(context, store));
    const codeObject = createComputerCodeObject(computer);

    context.register(nativeCommands, "computer", async (args, invocation) => {
        if (!invocation.localOwner) {
            throw new Error("Computer management requires the local Control owner.");
        }
        if (isHelp(args)) return result(usage);
        if (args[0] === "runtime" && args[1] === "install") {
            if (args.length !== 4) {
                throw new Error("Usage: devshell computer runtime install <instance> <directory>");
            }
            return result(
                await computer.install(
                    args[2]!,
                    resolve(invocation.workingDirectory ?? ".", args[3]!),
                    invocation.signal,
                ),
            );
        }
        if (args[0] === "runtime" && args[1] === "list") {
            return result(await store.runtimes());
        }
        if (args[0] === "runtime" && args[1] === "use" && args.length === 4) {
            return result(await computer.useRuntime(args[2]!, args[3]!, invocation.signal));
        }
        const { argv, instance } = parseLeadingInstance(args);
        if (argv[0] === "takeover") {
            return result(await computer.setControlMode(instance, "human", "cli"));
        }
        if (argv[0] === "release") {
            return result(await computer.setControlMode(instance, "shared", "cli"));
        }
        if (argv[0] === "mode") {
            const next = argv[1];
            if (next !== "shared" && next !== "human" && next !== "agent") {
                throw new Error("Usage: devshell computer --instance <name> mode <shared|human|agent>");
            }
            return result(await computer.setControlMode(instance, next, "cli"));
        }
        if (argv[0] === "close") {
            await computer.close(instance);
            return result({ closed: true, instance });
        }
        return result(
            await dispatchCliOperation(computer, codeObject, instance, argv, {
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
        if (isHelp(args)) return result(usage);
        const { argv, instance } = parseLeadingInstance(args, invocation.instance);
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
            await dispatchCliOperation(computer, codeObject, instance, argv, {
                actor: "model",
                requestId: invocation.requestId,
                signal: invocation.signal,
                ...(invocation.workspace === undefined ? {} : { workspace: invocation.workspace }),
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
            return await computer.useRuntime(
                instance,
                requireString(body.generation, "generation"),
                invocation.signal,
            );
        }
        if (body.op === "status") return await computer.status(instance);
        if (body.op === "windows") {
            return await computer.invoke(instance, "windows", {}, {
                actor: "human",
                signal: invocation.signal,
            });
        }
        if (body.op === "doctor") {
            return await computer.invoke(instance, "doctor", {}, {
                actor: "human",
                signal: invocation.signal,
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
            return await computer.input(instance, body.args, invocation.signal);
        }
        if (body.op === "type") {
            return await computer.invoke(
                instance,
                "type",
                { text: requireString(body.text, "text") },
                { actor: "human", signal: invocation.signal },
            );
        }
        if (body.op === "webrtcOffer") {
            const trusted = await readTrustedWebRtcConfig(context);
            return await computer.webrtcOffer(
                instance,
                {
                    sdp: requireString(body.sdp, "sdp"),
                    stunServers: trusted.stunServers,
                    viewerId: requireString(body.viewerId, "viewerId"),
                },
                invocation.signal,
            );
        }
        if (body.op === "webrtcClose") {
            return await computer.webrtcClose(
                instance,
                requireString(body.viewerId, "viewerId"),
                invocation.signal,
            );
        }
        if (body.op === "actions") {
            return await store.actions(instance);
        }
        if (body.op === "close") {
            await computer.close(instance);
            return null;
        }
        throw new Error(`Unknown Computer Viewer operation: ${String(body.op)}`);
    });

    context.register(streams, "computer-frames", async (stream, request, invocation) => {
        if (invocation.peer !== "web") {
            throw new Error("Computer frame stream requires WebUI.");
        }
        const body = payload(request.payload);
        const instance = requireString(body.instance, "instance");
        const session = await computer.session(instance);
        for await (const frame of session.frames(invocation.signal)) {
            await stream.write(frame);
        }
    });
}

export async function deactivate(): Promise<void> {
    const computer = runtime;
    runtime = undefined;
    await computer?.retire();
}
