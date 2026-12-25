import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ContextScopeTracker } from "@portable-devshell/extension/context";
import { BrowserRuntime, identity } from "./Browser.js";
import { parseSource } from "./Source.js";
import type { BrowserTarget } from "./Store.js";

const profileObj = strictObj({ profile: optStr });
const sourceKind = Type.Optional(Type.Union([Type.Literal("managed"), Type.Literal("extension")]));

export const browserCapability = defineCapabilityObject({
    callable: true,
    callableExample:
        'const b = devshell.browser("work"); await b.open({ url: "https://example.com" }); const snap = await b.snapshot(); await b.click({ ref: "e12" });',
    callableSignature: "(profile?: string | { profile?: string }): BrowserHandle",
    cli: {
        fallbackMethod: "exec",
        globalFlags: { profile: "p" },
        summary: "Manage and operate Playwright browser sessions on a Worker",
        title: "Browser",
    },
    handleMethods: [
        {
            input: strictObj({ url: optStr }),
            mutating: true,
            name: "open",
            summary:
                "Open or reuse this profile's browser session and optionally navigate to a URL.",
        },
        {
            mutating: true,
            name: "close",
            summary: "Close or disconnect this profile's browser session.",
        },
        {
            name: "state",
            summary: "Return active tab index and open tab titles/URLs for this profile.",
        },
        {
            name: "snapshot",
            summary: "Capture a structured accessibility/DOM snapshot with interactive refs.",
        },
        {
            input: strictObj({ url: nonEmpty }),
            mutating: true,
            name: "goto",
            summary: "Navigate the active tab to a URL.",
        },
        {
            input: strictObj({ ref: nonEmpty }),
            mutating: true,
            name: "click",
            summary: "Click an interactive element by snapshot ref.",
        },
        {
            input: strictObj({ ref: nonEmpty, text: Type.String() }),
            mutating: true,
            name: "fill",
            summary: "Fill text or a stored credential name into an input ref.",
        },
        {
            input: strictObj({ key: nonEmpty }),
            mutating: true,
            name: "press",
            summary: "Press a keyboard key in the active tab.",
        },
        {
            input: strictObj({ filename: optStr }),
            mutating: true,
            name: "screenshot",
            summary: "Capture a screenshot into this profile's output directory.",
        },
        {
            input: strictObj({ expression: nonEmpty }),
            mutating: true,
            name: "eval",
            summary: "Evaluate a JavaScript expression inside the active browser page.",
        },
        { name: "files", summary: "List output and downloaded files in this profile." },
        {
            input: strictObj({ destination: nonEmpty, file: nonEmpty }),
            mutating: true,
            name: "exportFile",
            summary: "Export a profile output file to a workspace-relative destination.",
        },
        { name: "source", summary: "Inspect this profile's source configuration." },
        { name: "credentials", summary: "List stored credential names available to this profile." },
    ],
    id: "browser",
    methods: [
        {
            cli: { aliases: ["profile list"] },
            example: "await devshell.browser.profiles()",
            name: "profiles",
            summary: "List browser profiles configured on the instance.",
        },
        {
            cli: { aliases: ["profile create"], positionals: ["name"] },
            example: "await devshell.browser.createProfile({ name: 'work' })",
            input: strictObj({ name: nonEmpty }),
            mutating: true,
            name: "createProfile",
            summary: "Create a named browser profile on the instance.",
        },
        {
            cli: { positionals: ["url"] },
            example: "await devshell.browser.open({ url: 'https://example.com' })",
            input: strictObj({ profile: optStr, url: optStr }),
            mutating: true,
            name: "open",
            summary: "Open or reuse a browser session and optionally navigate to a URL.",
        },
        {
            input: profileObj,
            mutating: true,
            name: "close",
            summary: "Close or disconnect the browser session.",
        },
        {
            input: profileObj,
            name: "state",
            summary: "Return active tab index and open tab titles/URLs.",
        },
        {
            example: "await devshell.browser.snapshot()",
            input: profileObj,
            name: "snapshot",
            summary: "Capture a structured accessibility/DOM snapshot with interactive refs.",
        },
        {
            cli: { positionals: ["url"] },
            input: strictObj({ profile: optStr, url: nonEmpty }),
            mutating: true,
            name: "goto",
            summary: "Navigate the active browser tab to a URL.",
        },
        {
            cli: { positionals: ["ref"] },
            input: strictObj({ profile: optStr, ref: nonEmpty }),
            mutating: true,
            name: "click",
            summary: "Click an interactive element by snapshot ref.",
        },
        {
            cli: { positionals: ["ref", "text"] },
            input: strictObj({ profile: optStr, ref: nonEmpty, text: Type.String() }),
            mutating: true,
            name: "fill",
            summary: "Fill text or a stored credential name into an input ref.",
        },
        {
            cli: { positionals: ["key"] },
            input: strictObj({ key: nonEmpty, profile: optStr }),
            mutating: true,
            name: "press",
            summary: "Press a keyboard key in the active browser tab.",
        },
        {
            input: strictObj({ filename: optStr, profile: optStr }),
            mutating: true,
            name: "screenshot",
            summary: "Capture a screenshot into the profile output directory.",
        },
        {
            cli: { positionals: ["expression"] },
            input: strictObj({ expression: nonEmpty, profile: optStr }),
            mutating: true,
            name: "eval",
            summary: "Evaluate a JavaScript expression inside the active browser page.",
        },
        {
            cli: { aliases: ["files list"] },
            input: profileObj,
            name: "files",
            summary: "List output and downloaded files in the profile directory.",
        },
        {
            cli: { aliases: ["files export"], positionals: ["file", "destination"] },
            input: strictObj({ destination: nonEmpty, file: nonEmpty, profile: optStr }),
            mutating: true,
            name: "exportFile",
            summary: "Export a profile output file to a workspace-relative destination.",
        },
        {
            cli: {
                aliases: ["profile source"],
                positionals: ["kind", "channel", "profileDirectory"],
            },
            input: strictObj({
                channel: optStr,
                kind: sourceKind,
                profile: optStr,
                profileDirectory: optStr,
            }),
            name: "source",
            summary: "Inspect or (Owner) configure the browser profile source.",
        },
        {
            cli: { aliases: ["credential list"] },
            input: profileObj,
            name: "credentials",
            summary: "List stored credential names available to the profile.",
        },
        {
            cli: { hidden: true, passthroughArgs: true },
            input: strictObj({ args: Type.Array(nonEmpty, { minItems: 1 }), profile: optStr }),
            mutating: true,
            name: "exec",
            summary: "Execute a Playwright CLI subcommand on the active browser session.",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["profile delete"] },
            input: profileObj,
            mutating: true,
            name: "deleteProfile",
            summary: "Delete a browser profile and its stored credentials.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["credential import"], positionals: ["file"] },
            input: strictObj({ file: nonEmpty, profile: optStr }),
            mutating: true,
            name: "importCredentials",
            summary: "Import Playwright credentials from a local dotenv file.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["credential clear"] },
            input: profileObj,
            mutating: true,
            name: "clearCredentials",
            summary: "Clear stored credentials for a browser profile.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["runtime list"], optionalInstance: true },
            input: strictObj({ instance: optStr }),
            name: "runtimeList",
            summary: "List installed Browser runtimes across instances.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: {
                aliases: ["runtime install"],
                optionalInstance: true,
                positionals: ["target", "directory"],
            },
            input: strictObj({ directory: optStr, target: optStr }),
            mutating: true,
            name: "runtimeInstall",
            summary: "Install a Browser runtime bundle onto an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: {
                aliases: ["runtime use"],
                optionalInstance: true,
                positionals: ["target", "generation"],
            },
            input: strictObj({ generation: optStr, target: optStr }),
            mutating: true,
            name: "runtimeUse",
            summary: "Activate an installed Browser runtime generation on an instance.",
            visibility: "owner",
        },
        {
            input: strictObj({
                allowPrivateHosts: Type.Optional(Type.Array(nonEmpty)),
                profile: optStr,
                timeoutMs: Type.Optional(Type.Integer({ maximum: 60000, minimum: 1000 })),
                url: nonEmpty,
                waitMs: Type.Optional(Type.Integer({ maximum: 30000, minimum: 0 })),
            }),
            name: "renderExtract",
            summary:
                "Render a JS-heavy HTTP(S) page in an isolated ephemeral context and return HTML and metadata.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary:
        "Operate Playwright browser sessions on the bound instance; call devshell.browser(profile) for a scoped profile handle.",
});

export const browserCapabilityDescriptor = browserCapability.descriptor;

export const browserViewerCapability = defineCapabilityObject({
    id: "browser-viewer",
    methods: [
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            mutating: true,
            name: "request",
            summary: "Browser Viewer WebUI RPC request.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "subscribe",
            summary: "Browser Viewer WebUI frame stream.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Browser Viewer WebUI RPC and frame stream.",
});

export const browserViewerCapabilityDescriptor = browserViewerCapability.descriptor;

const ownerDenied = (message: string) =>
    new ExtensionError({ code: "control.ownerAccessDenied", message, retryable: false });

function assertOwner(ctx: CodeObjectInvocationContext, label: string): void {
    if (ctx.audience !== "native" || !ctx.localOwner)
        throw ownerDenied(`${label} requires Owner authority.`);
}

function assertNativeOwner(ctx: CodeObjectInvocationContext, label: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) assertOwner(ctx, label);
}

function requireInstance(ctx: CodeObjectInvocationContext): string {
    if (typeof ctx.instance === "string" && ctx.instance.length > 0) return ctx.instance;
    throw new Error("Browser capability requires a bound instance.");
}

function asRecord(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value))
        throw new TypeError("Browser input must be an object.");
    return value as Record<string, ExtensionJsonValue>;
}

function reqStr(args: Record<string, ExtensionJsonValue>, key: string): string {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`Browser method requires a non-empty string "${key}".`);
}

function optStrVal(args: Record<string, ExtensionJsonValue>, key: string): string | undefined {
    const value = args[key];
    if (value === undefined) return undefined;
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`Browser option "${key}" must be a non-empty string.`);
}

function validateSafeFilename(filename: string): string {
    if (
        filename.includes("/") ||
        filename.includes("\\") ||
        filename.includes("\0") ||
        filename.startsWith("-") ||
        filename === "." ||
        filename === ".." ||
        filename.includes("..")
    ) {
        throw new TypeError(
            'Browser option "filename" must be a safe file name without path separators or leading "-".',
        );
    }
    return filename;
}

function resolveProfileFromTarget(target: ExtensionJsonValue): string {
    if (target === undefined) return "default";
    const options = typeof target === "string" ? { profile: target } : target;
    if (
        typeof options !== "object" ||
        options === null ||
        Array.isArray(options) ||
        Object.keys(options).some((k) => k !== "profile")
    ) {
        throw new TypeError(
            "devshell.browser(target) accepts a profile name string or { profile?: string }.",
        );
    }
    if (!("profile" in options)) return "default";
    const { profile } = options;
    if (typeof profile !== "string" || !profile.trim() || profile.includes("\0")) {
        throw new TypeError(
            'devshell.browser(target) option "profile" must be a non-empty string.',
        );
    }
    return profile;
}

function resolveRuntimeTarget(
    args: Record<string, ExtensionJsonValue>,
    ctx: CodeObjectInvocationContext,
    field: "directory" | "generation",
    usage: string,
): { instance: string; value: string } {
    const target = typeof args.target === "string" ? args.target : undefined;
    const second = typeof args[field] === "string" ? args[field] : undefined;
    if (target !== undefined && second !== undefined) return { instance: target, value: second };
    const value = second ?? target;
    if (value === undefined) throw new Error(`Usage: ${usage}`);
    return { instance: requireInstance(ctx), value };
}

const BLOCKED_EXEC_SUBCOMMANDS = new Set([
    "attach",
    "detach",
    "close-all",
    "kill-all",
    "show",
    "install",
    "delete-data",
    "run-code",
    "upload",
    "state-save",
    "state-load",
]);

function validateExecArgv(argv: readonly string[], isModelCaller: boolean): void {
    const cmd = argv[0];
    if (cmd === undefined || BLOCKED_EXEC_SUBCOMMANDS.has(cmd)) {
        throw new Error(`Browser exec subcommand "${cmd ?? ""}" is not permitted.`);
    }
    if (argv.some((token) => /^(?:-s(?:=|$)|--session(?:=|$)|--all(?:=|$))/.test(token))) {
        throw new Error("Browser sessions and runtimes are owned by DevShell.");
    }
    for (let i = 1; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (token === "--") break;
        if (token === "--config" || token.startsWith("--config=")) {
            throw new Error(`Browser exec flag "${token}" is not permitted.`);
        }
        const isShortFilenameFlag =
            token === "-f" ||
            token.startsWith("-f=") ||
            (token.startsWith("-f") && token.length > 2);
        const isFileFlag =
            token === "--filename" ||
            token.startsWith("--filename=") ||
            isShortFilenameFlag ||
            token === "--output" ||
            token.startsWith("--output=") ||
            token === "-o" ||
            token.startsWith("-o");
        if (isFileFlag) {
            if (isModelCaller) {
                throw new Error(
                    `Browser exec flag "${token}" is not permitted for model callers; use structured browser methods instead.`,
                );
            }
            if (
                token === "--output" ||
                token.startsWith("--output=") ||
                token === "-o" ||
                token.startsWith("-o")
            ) {
                throw new Error(`Browser exec flag "${token}" is not permitted.`);
            }
            if (token === "--filename" || token === "-f") {
                const next = argv[i + 1];
                if (typeof next !== "string") {
                    throw new TypeError(`Browser option "${token}" requires a file name.`);
                }
                validateSafeFilename(next);
                i += 1;
            } else if (token.startsWith("--filename=")) {
                validateSafeFilename(token.slice("--filename=".length));
            } else if (token.startsWith("-f=")) {
                validateSafeFilename(token.slice(3));
            } else if (token.startsWith("-f")) {
                validateSafeFilename(token.slice(2));
            }
        }
    }
    if ((cmd === "tab-select" || cmd === "tab-close") && argv[1] !== undefined) {
        if (!/^\d+$/.test(argv[1]) || !Number.isSafeInteger(Number(argv[1]))) {
            throw new TypeError(`Browser "${cmd}" index must be a non-negative integer.`);
        }
    }
}

function hasInstanceFlag(argv: readonly string[]): boolean {
    for (const token of argv) {
        if (token === "--") return false;
        if (
            token === "--instance" ||
            token.startsWith("--instance=") ||
            token === "-i" ||
            (token.startsWith("-i") && token.length > 2)
        ) {
            return true;
        }
    }
    return false;
}

export async function runBrowserCommand(
    browser: BrowserRuntime,
    scopes: ContextScopeTracker,
    target: BrowserTarget,
    argv: readonly string[],
    workspace: string | undefined,
    parentSignal: AbortSignal,
    ctxId: string | undefined,
): Promise<ExtensionJsonValue> {
    const key = identity(target);
    const cmd = argv[0];
    return await scopes.run(target.instance, ctxId, parentSignal, async (signal) => {
        if (cmd === "open") {
            scopes.attachSession(key, target.instance, ctxId);
        } else if (
            cmd !== undefined &&
            cmd !== "help" &&
            cmd !== "close" &&
            cmd !== "profile" &&
            cmd !== "files"
        ) {
            if (await browser.existing(target)) scopes.attachSession(key, target.instance, ctxId);
        }
        const out = await browser.command(target, argv, workspace, signal);
        if (cmd === "close") scopes.clearSession(key);
        return out;
    });
}

async function runProfileAction(
    browser: BrowserRuntime,
    scopes: ContextScopeTracker,
    target: BrowserTarget,
    method: string,
    args: Record<string, ExtensionJsonValue>,
    ctx: CodeObjectInvocationContext,
    allowSourceMutation: boolean,
): Promise<ExtensionJsonValue> {
    ctx.signal.throwIfAborted();
    assertNativeOwner(ctx, `browser.${method}`);
    identity(target);
    const runCmd = (argv: readonly string[]) =>
        runBrowserCommand(browser, scopes, target, argv, ctx.workspace, ctx.signal, ctx.ctxId);

    switch (method) {
        case "open": {
            const url = optStrVal(args, "url");
            return await runCmd(url === undefined ? ["open"] : ["open", url]);
        }
        case "close":
            return await runCmd(["close"]);
        case "state":
            return await scopes.run(target.instance, ctx.ctxId, ctx.signal, async (signal) => {
                const session = await browser.existing(target);
                if (session === undefined) throw new Error("Open the browser first.");
                scopes.attachSession(identity(target), target.instance, ctx.ctxId);
                return await session.request("state", null, { signal });
            });
        case "snapshot":
            return await runCmd(["snapshot"]);
        case "goto":
            return await runCmd(["goto", reqStr(args, "url")]);
        case "click":
            return await runCmd(["click", reqStr(args, "ref")]);
        case "fill": {
            const text = args.text;
            if (typeof text !== "string")
                throw new TypeError('Browser method requires a string "text".');
            return await runCmd(["fill", reqStr(args, "ref"), text]);
        }
        case "press":
            return await runCmd(["press", reqStr(args, "key")]);
        case "screenshot": {
            const filename = optStrVal(args, "filename");
            const safe = filename === undefined ? undefined : validateSafeFilename(filename);
            return await runCmd(
                safe === undefined ? ["screenshot"] : ["screenshot", `--filename=${safe}`],
            );
        }
        case "eval":
            return await runCmd(["eval", reqStr(args, "expression")]);
        case "files":
            return await runCmd(["files", "list"]);
        case "exportFile": {
            const file = reqStr(args, "file");
            const destination = reqStr(args, "destination");
            if (typeof ctx.workspace !== "string" || ctx.workspace.length === 0) {
                throw new Error("browser.exportFile requires a bound workspace.");
            }
            return await runCmd(["files", "export", file, destination]);
        }
        case "source": {
            const kind = optStrVal(args, "kind");
            const channel = optStrVal(args, "channel");
            const profileDirectory = optStrVal(args, "profileDirectory");
            if (
                allowSourceMutation &&
                (kind !== undefined || channel !== undefined || profileDirectory !== undefined)
            ) {
                assertOwner(ctx, "Changing a browser profile source");
                if (kind === "managed" && channel === undefined && profileDirectory === undefined) {
                    return await browser.configureSource(target, { kind: "managed" });
                }
                if (kind === "extension" && channel !== undefined) {
                    return await browser.configureSource(
                        target,
                        parseSource({
                            kind: "extension",
                            channel,
                            ...(profileDirectory ? { profileDirectory } : {}),
                        }),
                    );
                }
                throw new Error(
                    "Usage: profile source [managed | extension <channel> [profile-directory]]",
                );
            }
            return await runCmd(["profile", "source"]);
        }
        case "credentials":
            return await browser.credentials.names(target);
        default:
            throw new TypeError(`Unknown browser method: ${method}`);
    }
}

export function createBrowserCapabilityBinding(
    browser: BrowserRuntime,
    scopes: ContextScopeTracker,
): CodeObjectBinding {
    const handles = new Map<string, { target: BrowserTarget; untrack?: () => void }>();

    const targetOf = (
        args: Record<string, ExtensionJsonValue>,
        ctx: CodeObjectInvocationContext,
    ): BrowserTarget => ({
        instance: requireInstance(ctx),
        profile: optStrVal(args, "profile") ?? "default",
    });

    const profileHandler =
        (method: string, allowSourceMutation = false) =>
        (args: Record<string, ExtensionJsonValue>, ctx: CodeObjectInvocationContext) =>
            runProfileAction(
                browser,
                scopes,
                targetOf(args, ctx),
                method,
                args,
                ctx,
                allowSourceMutation,
            );

    return browserCapability.bind(
        {
            clearCredentials: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.clearCredentials");
                const target = targetOf(args, ctx);
                identity(target);
                await browser.credentials.clear(target);
                return "Credentials cleared.";
            },
            click: profileHandler("click"),
            close: profileHandler("close"),
            createProfile: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwner(ctx, "browser.createProfile");
                return await runBrowserCommand(
                    browser,
                    scopes,
                    { instance: requireInstance(ctx), profile: "default" },
                    ["profile", "create", reqStr(args, "name")],
                    ctx.workspace,
                    ctx.signal,
                    ctx.ctxId,
                );
            },
            credentials: profileHandler("credentials"),
            deleteProfile: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.deleteProfile");
                const target = targetOf(args, ctx);
                await browser.removeProfile(target);
                scopes.clearSession(identity(target));
                return "Profile deleted.";
            },
            eval: profileHandler("eval"),
            exec: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwner(ctx, "browser.exec");
                const argv = args.args as string[];
                if (ctx.audience === "model" && hasInstanceFlag(argv)) {
                    throw new Error(
                        "The model browser command binds to its current instance; omit --instance.",
                    );
                }
                if (argv[0] === "runtime") {
                    assertOwner(ctx, "Browser runtime management");
                    throw new Error(
                        "Usage: devshell browser runtime <install [instance] <dir> | list [--instance <name>] | use [instance] <generation>>",
                    );
                }
                if (argv[0] === "credential") {
                    assertOwner(ctx, "Credential management");
                    throw new Error("Usage: credential list | import <dotenv file> | clear");
                }
                if (argv[0] === "profile" && argv[1] === "delete") {
                    assertOwner(ctx, "Profile deletion");
                    throw new Error("Usage: devshell browser profile delete [--profile <name>]");
                }
                validateExecArgv(argv, ctx.audience === "model");
                return await runBrowserCommand(
                    browser,
                    scopes,
                    targetOf(args, ctx),
                    argv,
                    ctx.workspace,
                    ctx.signal,
                    ctx.ctxId,
                );
            },
            exportFile: profileHandler("exportFile"),
            files: profileHandler("files"),
            fill: profileHandler("fill"),
            goto: profileHandler("goto"),
            importCredentials: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.importCredentials");
                const target = targetOf(args, ctx);
                identity(target);
                return await browser.credentials.import(
                    target,
                    resolve(ctx.workingDirectory ?? ".", reqStr(args, "file")),
                );
            },
            open: profileHandler("open"),
            press: profileHandler("press"),
            profiles: async (_args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwner(ctx, "browser.profiles");
                return await runBrowserCommand(
                    browser,
                    scopes,
                    { instance: requireInstance(ctx), profile: "default" },
                    ["profile", "list"],
                    ctx.workspace,
                    ctx.signal,
                    ctx.ctxId,
                );
            },
            renderExtract: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwner(ctx, "browser.renderExtract");
                const target = targetOf(args, ctx);
                const url = reqStr(args, "url");
                const waitMs = typeof args.waitMs === "number" ? args.waitMs : undefined;
                const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
                const configuredAllow = await browser.allowPrivateHosts();
                const requestedAllow = Array.isArray(args.allowPrivateHosts)
                    ? args.allowPrivateHosts.filter(
                          (item): item is string => typeof item === "string",
                      )
                    : undefined;
                let effectiveAllowPrivateHosts: string[];
                if (requestedAllow === undefined) {
                    effectiveAllowPrivateHosts = configuredAllow;
                } else if (ctx.localOwner) {
                    effectiveAllowPrivateHosts = [
                        ...new Set([...configuredAllow, ...requestedAllow]),
                    ];
                } else {
                    const allowedSet = new Set(
                        configuredAllow.map((item) => item.trim().toLowerCase()),
                    );
                    effectiveAllowPrivateHosts = allowedSet.has("*")
                        ? requestedAllow
                        : requestedAllow.filter((item) =>
                              allowedSet.has(item.trim().toLowerCase()),
                          );
                }
                return await scopes.run(target.instance, ctx.ctxId, ctx.signal, async (signal) => {
                    scopes.attachSession(identity(target), target.instance, ctx.ctxId);
                    return await browser.renderExtract(
                        target,
                        {
                            allowPrivateHosts: effectiveAllowPrivateHosts,
                            url,
                            ...(timeoutMs === undefined ? {} : { timeoutMs }),
                            ...(waitMs === undefined ? {} : { waitMs }),
                        },
                        signal,
                    );
                });
            },
            runtimeInstall: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.runtimeInstall");
                const { instance, value } = resolveRuntimeTarget(
                    args,
                    ctx,
                    "directory",
                    "devshell browser runtime install [instance] <directory>",
                );
                return await browser.install(
                    instance,
                    resolve(ctx.workingDirectory ?? ".", value),
                    ctx.signal,
                );
            },
            runtimeList: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.runtimeList");
                const runtimes = await browser.store.runtimes();
                return args.instance === undefined
                    ? runtimes
                    : runtimes.filter((entry) => entry.instance === args.instance);
            },
            runtimeUse: async (args, ctx) => {
                ctx.signal.throwIfAborted();
                assertOwner(ctx, "browser.runtimeUse");
                const { instance, value } = resolveRuntimeTarget(
                    args,
                    ctx,
                    "generation",
                    "devshell browser runtime use [instance] <generation>",
                );
                return await browser.useRuntime(instance, value, ctx.signal);
            },
            screenshot: profileHandler("screenshot"),
            snapshot: profileHandler("snapshot"),
            source: profileHandler("source", true),
            state: profileHandler("state"),
        },
        {
            closeHandle: (handleId) => {
                // Closing a handle releases the handle reference without closing browser tabs.
                const entry = handles.get(handleId);
                handles.delete(handleId);
                entry?.untrack?.();
            },
            invokeHandle: async (handleId, method, input, ctx) => {
                ctx.signal.throwIfAborted();
                const entry = handles.get(handleId);
                if (entry === undefined) throw new Error(`Browser handle ${handleId} is not open.`);
                return await runProfileAction(
                    browser,
                    scopes,
                    entry.target,
                    method,
                    asRecord(input),
                    ctx,
                    false,
                );
            },
            openHandle: (targetInput, ctx) => {
                ctx.signal.throwIfAborted();
                assertNativeOwner(ctx, "browser.openHandle");
                const instance = requireInstance(ctx);
                const target: BrowserTarget = {
                    instance,
                    profile: resolveProfileFromTarget(targetInput),
                };
                identity(target);
                const handleId = `browser_${randomUUID()}`;
                const untrack =
                    ctx.ctxId === undefined
                        ? undefined
                        : scopes.track(instance, ctx.ctxId, () => {
                              handles.delete(handleId);
                          });
                handles.set(handleId, { target, ...(untrack === undefined ? {} : { untrack }) });
                return handleId;
            },
        },
    );
}
