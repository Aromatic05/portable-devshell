import { randomUUID } from "node:crypto";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import { BrowserRuntime, identity } from "./Browser.js";
import type { BrowserTarget } from "./Store.js";

interface OpenBrowserHandle {
    readonly target: BrowserTarget;
}

function asRecord(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError("Browser code object input must be an object.");
    }
    return value as Record<string, ExtensionJsonValue>;
}

function requireString(args: Record<string, ExtensionJsonValue>, key: string): string {
    const value = args[key];
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`Browser method requires a non-empty string "${key}".`);
    }
    return value;
}

function optionalString(args: Record<string, ExtensionJsonValue>, key: string): string | undefined {
    const value = args[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`Browser option "${key}" must be a non-empty string.`);
    }
    return value;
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

function requireInstance(context: CodeObjectInvocationContext): string {
    if (typeof context.instance !== "string" || context.instance.length === 0) {
        throw new Error("Browser code object requires a bound instance.");
    }
    return context.instance;
}

function resolveProfileFromTarget(target: ExtensionJsonValue): string {
    if (target === undefined || target === null) return "default";
    if (typeof target === "string") {
        return target.length > 0 ? target : "default";
    }
    if (typeof target === "object" && !Array.isArray(target)) {
        const record = target as Record<string, ExtensionJsonValue>;
        const profile = record.profile;
        if (profile === undefined) return "default";
        if (typeof profile === "string" && profile.length > 0) return profile;
        throw new TypeError('devshell.browser(target) option "profile" must be a non-empty string.');
    }
    throw new TypeError("devshell.browser(target) accepts a profile name string or { profile?: string }.");
}

async function dispatchProfileMethod(
    browser: BrowserRuntime,
    target: BrowserTarget,
    method: string,
    args: Record<string, ExtensionJsonValue>,
    context: CodeObjectInvocationContext,
): Promise<ExtensionJsonValue> {
    context.signal.throwIfAborted();
    identity(target);
    switch (method) {
        case "open": {
            const url = optionalString(args, "url");
            return await browser.command(
                target,
                url === undefined ? ["open"] : ["open", url],
                context.workspace,
                context.signal,
            );
        }
        case "close":
            return await browser.command(target, ["close"], context.workspace, context.signal);
        case "state": {
            const session = await browser.existing(target);
            if (session === undefined) throw new Error("Open the browser first.");
            return await session.request("state", null, { signal: context.signal });
        }
        case "snapshot":
            return await browser.command(target, ["snapshot"], context.workspace, context.signal);
        case "goto": {
            const url = requireString(args, "url");
            return await browser.command(target, ["goto", url], context.workspace, context.signal);
        }
        case "click": {
            const ref = requireString(args, "ref");
            return await browser.command(target, ["click", ref], context.workspace, context.signal);
        }
        case "fill": {
            const ref = requireString(args, "ref");
            const text = requireString(args, "text");
            return await browser.command(target, ["fill", ref, text], context.workspace, context.signal);
        }
        case "press": {
            const key = requireString(args, "key");
            return await browser.command(target, ["press", key], context.workspace, context.signal);
        }
        case "screenshot": {
            const filename = optionalString(args, "filename");
            const safeFilename = filename === undefined ? undefined : validateSafeFilename(filename);
            return await browser.command(
                target,
                safeFilename === undefined ? ["screenshot"] : ["screenshot", `--filename=${safeFilename}`],
                context.workspace,
                context.signal,
            );
        }
        case "eval": {
            const expression = requireString(args, "expression");
            return await browser.command(target, ["eval", expression], context.workspace, context.signal);
        }
        case "files":
            return await browser.command(target, ["files", "list"], context.workspace, context.signal);
        case "exportFile": {
            const file = requireString(args, "file");
            const destination = requireString(args, "destination");
            if (typeof context.workspace !== "string" || context.workspace.length === 0) {
                throw new Error("browser.exportFile requires a bound workspace.");
            }
            return await browser.command(
                target,
                ["files", "export", file, destination],
                context.workspace,
                context.signal,
            );
        }
        case "source":
            return await browser.command(target, ["profile", "source"], context.workspace, context.signal);
        case "credentials":
            return await browser.credentials.names(target);
        default:
            throw new TypeError(`Unknown browser method: ${method}`);
    }
}

export function createBrowserCodeObject(browser: BrowserRuntime): CodeObjectBinding {
    const handles = new Map<string, OpenBrowserHandle>();

    return Object.freeze({
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const instance = requireInstance(context);
            const args = asRecord(input);
            if (method === "profiles") {
                return await browser.command(
                    { instance, profile: "default" },
                    ["profile", "list"],
                    context.workspace,
                    context.signal,
                );
            }
            if (method === "createProfile") {
                const name = requireString(args, "name");
                return await browser.command(
                    { instance, profile: "default" },
                    ["profile", "create", name],
                    context.workspace,
                    context.signal,
                );
            }
            const profile = optionalString(args, "profile") ?? "default";
            return await dispatchProfileMethod(browser, { instance, profile }, method, args, context);
        },
        openHandle: (
            target: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): string => {
            context.signal.throwIfAborted();
            const instance = requireInstance(context);
            const profile = resolveProfileFromTarget(target);
            const resolved: BrowserTarget = { instance, profile };
            identity(resolved);
            const handleId = `browser_${randomUUID()}`;
            handles.set(handleId, { target: resolved });
            return handleId;
        },
        invokeHandle: async (
            handleId: string,
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const entry = handles.get(handleId);
            if (entry === undefined) {
                throw new Error(`Browser handle ${handleId} is not open.`);
            }
            return await dispatchProfileMethod(browser, entry.target, method, asRecord(input), context);
        },
        closeHandle: (handleId: string): void => {
            // Closing a Code Mode handle releases the handle reference without closing browser tabs.
            handles.delete(handleId);
        },
    });
}
