import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    optBool,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ContextScopeTracker } from "@portable-devshell/extension/context";
import type { ComputerRuntime } from "./Computer.js";
import { runComputerScript } from "./ComputerScriptRunner.js";
import type { ComputerControlMode } from "./Store.js";

const optInt = Type.Optional(Type.Integer());
const optNum = Type.Optional(Type.Number());
const optButton = Type.Optional(Type.String({ enum: ["left", "middle", "right"] }));
const pointSchema = strictObj({ x: Type.Number(), y: Type.Number() });
const regionSchema = strictObj({
    height: Type.Number(),
    width: Type.Number(),
    x: Type.Number(),
    y: Type.Number(),
});
const revWinFlags = { expectedRevision: "revision", windowId: "window" };
const winFlag = { windowId: "window" };

const DESKTOP_OPS = [
    "doctor",
    "displays",
    "windows",
    "focus",
    "observe",
    "act",
    "click",
    "drag",
    "scroll",
    "type",
    "key",
    "waitFor",
    "screenshot",
    "clipboard",
    "status",
] as const;

const DESKTOP_OP_SET = new Set<string>(DESKTOP_OPS);
const HANDLE_OP_SET = new Set<string>([
    "focus",
    "observe",
    "act",
    "click",
    "drag",
    "scroll",
    "type",
    "key",
    "waitFor",
    "screenshot",
]);

const observeProps = { includeBounds: optBool, maxDepth: optInt, maxNodes: optInt };
const actProps = { action: nonEmpty, expectedRevision: optInt, ref: nonEmpty, value: optStr };
const clickProps = {
    button: optButton,
    count: optInt,
    expectedRevision: optInt,
    ref: optStr,
    x: optNum,
    y: optNum,
};
const dragProps = {
    button: optButton,
    expectedRevision: optInt,
    from: pointSchema,
    steps: optInt,
    to: pointSchema,
};
const scrollProps = {
    dx: optNum,
    dy: Type.Number(),
    expectedRevision: optInt,
    x: optNum,
    y: optNum,
};
const typeProps = { expectedRevision: optInt, ref: optStr, submit: optBool, text: nonEmpty };
const keyProps = { combo: nonEmpty, expectedRevision: optInt };
const waitForProps = { name: optStr, role: optStr, text: optStr, timeoutMs: optInt };
const screenshotProps = { out: optStr, region: Type.Optional(regionSchema) };
const ownerMethod = { audiences: ["native"] as const, visibility: "owner" as const };

export const computerCapability = defineCapabilityObject({
    callable: true,
    callableExample:
        "const win = devshell.computer({ windowId: 'w_1' }); const snap = await win.observe(); await win.act({ ref: 'e12', action: 'click', expectedRevision: snap.revision });",
    callableSignature: "(target?: { windowId?: string; display?: string }): ComputerHandle",
    cli: {
        summary: "Operate graphical desktops via structured actions or JS script",
        title: "Computer",
    },
    handleMethods: [
        { name: "focus", mutating: true, summary: "Focus the bound window." },
        {
            input: strictObj(observeProps),
            name: "observe",
            summary: "Read the semantic accessibility tree for the bound window or display.",
        },
        {
            input: strictObj(actProps),
            mutating: true,
            name: "act",
            summary: "Perform a semantic action on a ref inside the bound scope.",
        },
        {
            input: strictObj(clickProps),
            mutating: true,
            name: "click",
            summary: "Click by ref or logical coordinates inside the bound scope.",
        },
        {
            input: strictObj(dragProps),
            mutating: true,
            name: "drag",
            summary: "Drag between two logical coordinates inside the bound scope.",
        },
        {
            input: strictObj(scrollProps),
            mutating: true,
            name: "scroll",
            summary: "Scroll inside the bound scope.",
        },
        {
            input: strictObj(typeProps),
            mutating: true,
            name: "type",
            summary: "Enter Unicode text inside the bound scope.",
        },
        {
            input: strictObj(keyProps),
            mutating: true,
            name: "key",
            summary: "Send a key press or shortcut combination inside the bound scope.",
        },
        {
            input: strictObj(waitForProps),
            name: "waitFor",
            summary: "Poll semantic state inside the bound scope until matching element appears.",
        },
        {
            input: strictObj(screenshotProps),
            name: "screenshot",
            summary: "Capture a screenshot of the bound window or display.",
        },
    ],
    id: "computer",
    methods: [
        {
            example: "await devshell.computer.doctor()",
            name: "doctor",
            summary: "Diagnose display server, compositor, AT-SPI, input, and capture readiness.",
        },
        {
            example: "await devshell.computer.displays()",
            name: "displays",
            summary: "List connected displays with logical dimensions and DPI scale.",
        },
        {
            cli: { flagNames: { appId: "app" } },
            example: "await devshell.computer.windows()",
            input: strictObj({ appId: optStr, display: optStr, title: optStr }),
            name: "windows",
            summary: "Enumerate top-level desktop windows with optional appId/title filters.",
        },
        {
            cli: { flagNames: winFlag, positionals: ["windowId"] },
            input: strictObj({ windowId: nonEmpty }),
            mutating: true,
            name: "focus",
            summary: "Focus and activate a desktop window by id.",
        },
        {
            cli: { flagNames: { maxDepth: "depth", windowId: "window" } },
            example: "await devshell.computer.observe({ focused: true })",
            input: strictObj({
                ...observeProps,
                display: optStr,
                focused: optBool,
                windowId: optStr,
            }),
            name: "observe",
            summary:
                "Read the semantic accessibility tree (AT-SPI) with element refs and observation revision.",
        },
        {
            cli: { flagNames: revWinFlags, positionals: ["ref", "action"] },
            example:
                "await devshell.computer.act({ ref: 'e12', action: 'click', expectedRevision: 3 })",
            input: strictObj({ ...actProps, windowId: optStr }),
            mutating: true,
            name: "act",
            summary:
                "Perform a semantic accessibility action (click/press/setValue/focus/toggle) on a ref.",
        },
        {
            cli: { flagNames: revWinFlags, positionals: ["ref", "y"] },
            input: strictObj({ ...clickProps, display: optStr, windowId: optStr }),
            mutating: true,
            name: "click",
            summary: "Click an element by ref or logical coordinates.",
        },
        {
            cli: { flagNames: revWinFlags },
            input: strictObj({ ...dragProps, display: optStr, windowId: optStr }),
            mutating: true,
            name: "drag",
            summary: "Drag the pointer between two logical coordinates.",
        },
        {
            cli: { flagNames: revWinFlags },
            input: strictObj({ ...scrollProps, display: optStr, windowId: optStr }),
            mutating: true,
            name: "scroll",
            summary: "Scroll at the current or specified logical coordinates.",
        },
        {
            cli: { flagNames: revWinFlags, positionals: ["text"], variadicPositional: true },
            input: strictObj({ ...typeProps, windowId: optStr }),
            mutating: true,
            name: "type",
            summary: "Enter Unicode text into the focused element or an explicit ref.",
        },
        {
            cli: { flagNames: revWinFlags, positionals: ["combo"] },
            input: strictObj({ ...keyProps, windowId: optStr }),
            mutating: true,
            name: "key",
            summary: "Send a key press or shortcut combination (e.g. Ctrl+Shift+P, Super+Return).",
        },
        {
            cli: { flagNames: winFlag },
            input: strictObj({ ...waitForProps, windowId: optStr }),
            name: "waitFor",
            summary:
                "Poll semantic desktop state until a matching element appears or timeout elapses.",
        },
        {
            cli: { flagNames: winFlag },
            input: strictObj({ ...screenshotProps, display: optStr, windowId: optStr }),
            name: "screenshot",
            summary:
                "Capture a screenshot fallback image (optionally exporting to a workspace-relative path).",
        },
        {
            cli: { positionals: ["op", "text"], variadicPositional: true },
            input: strictObj({ op: Type.String({ enum: ["get", "set"] }), text: optStr }),
            mutating: true,
            name: "clipboard",
            summary: "Read or write the desktop clipboard.",
        },
        {
            name: "status",
            summary:
                "Return current controlMode (shared/human/agent), viewer count, and observation revision.",
        },
        {
            cli: { positionals: ["source"], shortFlags: { f: "file" }, variadicPositional: true },
            input: strictObj({ file: optStr, source: optStr }),
            mutating: true,
            name: "run",
            summary:
                "Run a QuickJS desktop script with injected `computer`, `console`, and `sleep`.",
        },
        {
            ...ownerMethod,
            cli: { aliases: ["runtime list"], optionalInstance: true },
            input: strictObj({ instance: optStr }),
            name: "runtimeList",
            summary: "List installed Computer runtimes across instances.",
        },
        {
            ...ownerMethod,
            cli: {
                aliases: ["runtime install"],
                optionalInstance: true,
                positionals: ["target", "directory"],
            },
            input: strictObj({ directory: optStr, target: optStr }),
            mutating: true,
            name: "runtimeInstall",
            summary: "Install a Computer runtime directory onto an instance.",
        },
        {
            ...ownerMethod,
            cli: {
                aliases: ["runtime use"],
                optionalInstance: true,
                positionals: ["target", "generation"],
            },
            input: strictObj({ generation: optStr, target: optStr }),
            mutating: true,
            name: "runtimeUse",
            summary: "Bind an already-installed Computer runtime generation to an instance.",
        },
        {
            ...ownerMethod,
            mutating: true,
            name: "takeover",
            summary: "Switch an instance desktop to human takeover mode.",
        },
        {
            ...ownerMethod,
            mutating: true,
            name: "release",
            summary: "Release an instance desktop back to shared mode.",
        },
        {
            ...ownerMethod,
            cli: { positionals: ["mode"] },
            input: strictObj({ mode: Type.String({ enum: ["shared", "human", "agent"] }) }),
            mutating: true,
            name: "mode",
            summary: "Set desktop control arbitration mode (shared, human, or agent).",
        },
        {
            ...ownerMethod,
            mutating: true,
            name: "close",
            summary: "Close the active Computer session on an instance.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary:
        "Observe and operate the graphical desktop on the bound instance via Accessibility First and Screenshot Fallback.",
});

export const computerCapabilityDescriptor = computerCapability.descriptor;

export const computerViewerCapability = defineCapabilityObject({
    id: "computer-viewer",
    methods: [
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            mutating: true,
            name: "request",
            summary: "Computer Viewer WebUI RPC request.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            input: Type.Record(Type.String(), Type.Any()),
            name: "subscribe",
            summary: "Computer Viewer WebUI frame stream.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Computer Viewer WebUI RPC and frame stream.",
});

export const computerViewerCapabilityDescriptor = computerViewerCapability.descriptor;

type Args = Record<string, ExtensionJsonValue>;
interface HandleEntry {
    readonly scope: {
        readonly display?: string;
        readonly instance: string;
        readonly windowId?: string;
    };
    readonly untrack?: () => void;
}

export function createComputerCapabilityBinding(
    runtime: ComputerRuntime,
    scopes: ContextScopeTracker,
): CodeObjectBinding {
    const handles = new Map<string, HandleEntry>();

    const invokeDesktop = async (
        op: string,
        rawArgs: Args,
        ctx: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue> => {
        ctx.signal.throwIfAborted();
        assertNativeOwner(ctx, op);
        const instance = requireInstance(ctx);
        const args = normalizeOpArgs(op, rawArgs);
        return await scopes.run(instance, ctx.ctxId, ctx.signal, async (signal) => {
            if (op !== "status") scopes.attachSession(instance, instance, ctx.ctxId);
            return await runtime.invoke(instance, op, args, {
                actor: ctx.audience === "model" ? "model" : "cli",
                signal,
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
        });
    };

    const scriptBinding: CodeObjectBinding = Object.freeze<CodeObjectBinding>({
        invoke: async (method, input, ctx) => {
            ctx.signal.throwIfAborted();
            if (!DESKTOP_OP_SET.has(method))
                throw new TypeError(`Unknown computer method: ${method}`);
            return await runtime.invoke(
                requireInstance(ctx),
                method,
                normalizeOpArgs(method, asRecord(input)),
                {
                    actor: ctx.audience === "model" ? "model" : "cli",
                    signal: ctx.signal,
                    ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
                },
            );
        },
    });

    const handlers: Record<
        string,
        (args: Args, ctx: CodeObjectInvocationContext) => Promise<ExtensionJsonValue>
    > = {
        close: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "close");
            const instance = requireInstance(ctx);
            await runtime.close(instance);
            scopes.clearSession(instance);
            return { closed: true, instance };
        },
        mode: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "mode");
            return await runtime.setControlMode(
                requireInstance(ctx),
                args.mode as ComputerControlMode,
                "cli",
            );
        },
        release: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "release");
            return await runtime.setControlMode(requireInstance(ctx), "shared", "cli");
        },
        run: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, "run");
            const instance = requireInstance(ctx);
            if (typeof args.file === "string" && (ctx.audience === "model" || !ctx.localOwner)) {
                throw new ExtensionError({
                    code: "control.ownerAccessDenied",
                    message:
                        'Method "computer.run" with "file" requires local Owner authority; pass inline "source" instead.',
                    retryable: false,
                });
            }
            const source =
                typeof args.file === "string"
                    ? await readFile(resolve(ctx.workingDirectory ?? ".", args.file), "utf8")
                    : typeof args.source === "string"
                      ? args.source
                      : undefined;
            if (source === undefined || source.length === 0) {
                throw new TypeError('Usage: devshell computer run "<js>" | run --file <path>');
            }
            return await scopes.run(instance, ctx.ctxId, ctx.signal, async (signal) => {
                scopes.attachSession(instance, instance, ctx.ctxId);
                const ran = await runComputerScript({
                    actor: ctx.audience === "model" ? "model" : "cli",
                    binding: scriptBinding,
                    instance,
                    requestId: ctx.requestId,
                    signal,
                    source,
                    ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
                });
                return { logs: ran.logs, value: ran.value };
            });
        },
        runtimeInstall: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "runtimeInstall");
            const { instance, value: directory } = resolveRuntimePair(
                args.target,
                args.directory,
                ctx.instance,
                "Usage: devshell computer runtime install [instance] <directory>",
            );
            return await runtime.install(
                instance,
                resolve(ctx.workingDirectory ?? ".", directory),
                ctx.signal,
            );
        },
        runtimeList: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "runtimeList");
            const runtimes = await runtime.store.runtimes();
            return typeof args.instance === "string"
                ? runtimes.filter((entry) => entry.instance === args.instance)
                : runtimes;
        },
        runtimeUse: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "runtimeUse");
            const { instance, value: generation } = resolveRuntimePair(
                args.target,
                args.generation,
                ctx.instance,
                "Usage: devshell computer runtime use [instance] <generation>",
            );
            return await runtime.useRuntime(instance, generation, ctx.signal);
        },
        takeover: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "takeover");
            return await runtime.setControlMode(requireInstance(ctx), "human", "cli");
        },
    };
    for (const op of DESKTOP_OPS) handlers[op] = (args, ctx) => invokeDesktop(op, args, ctx);

    return computerCapability.bind(handlers, {
        closeHandle: (handleId) => {
            const entry = handles.get(handleId);
            handles.delete(handleId);
            entry?.untrack?.();
        },
        invokeHandle: async (handleId, method, input, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, method);
            if (!HANDLE_OP_SET.has(method))
                throw new TypeError(`Unknown computer handle method: ${method}`);
            const entry = handles.get(handleId);
            if (entry === undefined) throw new Error(`Computer handle ${handleId} is not open.`);
            const merged = normalizeOpArgs(method, {
                ...(entry.scope.display === undefined ? {} : { display: entry.scope.display }),
                ...(entry.scope.windowId === undefined ? {} : { windowId: entry.scope.windowId }),
                ...asRecord(input),
            });
            return await scopes.run(entry.scope.instance, ctx.ctxId, ctx.signal, async (signal) => {
                scopes.attachSession(entry.scope.instance, entry.scope.instance, ctx.ctxId);
                return await runtime.invoke(entry.scope.instance, method, merged, {
                    actor: ctx.audience === "model" ? "model" : "cli",
                    signal,
                    ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
                });
            });
        },
        openHandle: (target, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwner(ctx, "openHandle");
            const instance = requireInstance(ctx);
            const scope = parseHandleTarget(target, instance);
            const handleId = `computer_${randomUUID()}`;
            const untrack =
                ctx.ctxId === undefined
                    ? undefined
                    : scopes.track(instance, ctx.ctxId, () => {
                          handles.delete(handleId);
                      });
            handles.set(handleId, { scope, ...(untrack === undefined ? {} : { untrack }) });
            return handleId;
        },
    });
}

function normalizeOpArgs(op: string, args: Args): Args {
    if (
        op === "observe" &&
        args.windowId === undefined &&
        args.display === undefined &&
        args.focused === undefined
    ) {
        return { ...args, focused: true };
    }
    if (op !== "click") return args;
    if (args.y !== undefined && args.x === undefined && typeof args.ref === "string") {
        const x = Number(args.ref);
        if (!Number.isFinite(x) || typeof args.y !== "number" || !Number.isFinite(args.y)) {
            throw new TypeError("Click coordinates must be finite numbers.");
        }
        const { ref: _ref, ...rest } = args;
        return { ...rest, x, y: args.y };
    }
    const hasRef = typeof args.ref === "string" && args.ref.length > 0;
    const hasCoords = typeof args.x === "number" && typeof args.y === "number";
    if (!hasRef && !hasCoords) {
        throw new TypeError("Usage: devshell computer click (<ref> | <x> <y>)");
    }
    if (hasCoords && (!Number.isFinite(args.x as number) || !Number.isFinite(args.y as number))) {
        throw new TypeError("Click coordinates must be finite numbers.");
    }
    return args;
}

function resolveRuntimePair(
    target: ExtensionJsonValue | undefined,
    second: ExtensionJsonValue | undefined,
    boundInstance: string | undefined,
    usage: string,
): { readonly instance: string; readonly value: string } {
    const firstStr = typeof target === "string" && target.length > 0 ? target : undefined;
    const secondStr = typeof second === "string" && second.length > 0 ? second : undefined;
    if (firstStr !== undefined && secondStr !== undefined)
        return { instance: firstStr, value: secondStr };
    const value = secondStr ?? firstStr;
    if (value === undefined || !boundInstance) throw new TypeError(usage);
    return { instance: boundInstance, value };
}

function parseHandleTarget(target: ExtensionJsonValue, instance: string): HandleEntry["scope"] {
    const options = typeof target === "string" ? { windowId: target } : target;
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
        throw new TypeError(
            "devshell.computer(target) accepts a windowId string or { windowId?: string, display?: string }.",
        );
    }
    const scope: { display?: string; windowId?: string } = {};
    for (const [key, value] of Object.entries(options)) {
        if (key !== "windowId" && key !== "display")
            throw new TypeError(`Unknown computer target field: ${key}`);
        if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
            throw new TypeError(`Computer target ${key} must be a non-empty string.`);
        }
        scope[key] = value;
    }
    return { instance, ...scope };
}

function asRecord(value: ExtensionJsonValue | undefined): Args {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value))
        throw new TypeError("Computer method input must be an object.");
    return value as Args;
}

function requireInstance(ctx: CodeObjectInvocationContext): string {
    if (typeof ctx.instance === "string" && ctx.instance.length > 0) return ctx.instance;
    throw new Error("Computer capability requires a bound instance.");
}

function assertNativeOwner(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) requireOwner(ctx, method);
}

function requireOwner(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `Method "computer.${method}" requires Owner authority.`,
            retryable: false,
        });
    }
}
