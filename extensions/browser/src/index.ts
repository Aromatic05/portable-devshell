import { resolve } from "node:path";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import {
    extractGnuOptions,
    modelCommands,
    nativeCommands,
    parseGnuArgs,
    resolveCliInstance,
    type CliCommandResult,
} from "@portable-devshell/extension/cli";
import { objects as codeObjects } from "@portable-devshell/extension/code";
import { routes, streams } from "@portable-devshell/extension/control";
import { provides as serviceProvides } from "@portable-devshell/extension/service";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";
import { BrowserRuntime, identity } from "./Browser.js";
import { createBrowserCodeObject } from "./BrowserCodeObject.js";
import { BrowserStore, type BrowserTarget } from "./Store.js";
import { parseSource } from "./Source.js";

let runtime: BrowserRuntime | undefined;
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
        return result(await browser.command(target, [...argv]));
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
        return result(await browser.command(target, [...argv], invocation.workspace));
    });
    context.register(codeObjects, "browser", createBrowserCodeObject(browser));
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
            return await browser.renderExtract(
                { instance: invocation.instance, profile },
                {
                    url,
                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                    ...(waitMs === undefined ? {} : { waitMs }),
                },
                invocation.signal,
            );
        },
    });
    context.register(routes, "browser-request", async (request, invocation) => {
        if (invocation.peer !== "web") throw new Error("Browser Viewer requests require WebUI.");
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
        if (body.op === "runtime-use") return browser.useRuntime(instance, string(body.args), invocation.signal);
        const target = { instance, profile: string(body.profile) };
        identity(target);
        if (body.op === "profile-source") return store.profileSource(target);
        if (body.op === "profile-source-set") return browser.configureSource(target, parseSource(body.args));
        if (body.op === "credentials") return browser.credentials.names(target);
        if (body.op === "credentials-import") return browser.credentials.replace(target, string(body.args));
        if (body.op === "credentials-clear") { await browser.credentials.clear(target); return null; }
        if (body.op === "profile-delete") { await browser.removeProfile(target); return null; }
        if (body.op === "files") return (await browser.files(target)).entries;
        if (body.op === "actions") return store.actions(target);
        if (body.op === "requests") return store.requests(target);
        if (body.op === "file-share") return browser.shareFile(target, string(body.args));
        if (body.op === "command") {
            if (!Array.isArray(body.args)) throw new Error("Invalid Browser command.");
            return browser.command(target, body.args.map(string));
        }
        if (body.op === "state") return (await browser.existing(target))?.request("state") ?? null;
        if (body.op === "input") return browser.input(target, body.args);
        throw new Error("Unknown Browser Viewer operation.");
    });
    context.register(streams, "browser-frames", async (stream, request, invocation) => {
        if (invocation.peer !== "web") throw new Error("Browser Viewer streams require WebUI.");
        const body = payload(request.payload);
        const target = { instance: string(body.instance), profile: string(body.profile) };
        identity(target);
        const session = await browser.existing(target);
        if (!session) throw new Error("Open the browser first.");
        for await (const frame of session.frames(invocation.signal)) await stream.write(frame);
    });
}

export async function deactivate(): Promise<void> {
    const browser = runtime;
    runtime = undefined;
    if (browser !== undefined) { await browser.retire(); await browser.store.close(); }
}

export async function instanceGenerationRetired(event: { instance: string }): Promise<void> {
    await runtime?.retire(event.instance);
}
