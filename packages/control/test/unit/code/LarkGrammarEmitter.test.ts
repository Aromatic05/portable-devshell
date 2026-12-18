import assert from "node:assert/strict";
import test from "node:test";

import { Endpoint, type ToolDefinition } from "@portable-devshell/shared";

import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../src/code/Api.js";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.js";
import { emitCodeModeLarkGrammar } from "../../../src/code/schema/LarkGrammarEmitter.js";
import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.js";

const makeMethod = (name: string, summary = `${name}.`) => ({
    audiences: ["native", "model"] as ("native" | "model")[],
    inputSchema: { type: "object" },
    name,
    summary,
});

const makeDesc = (
    id: string,
    methods: readonly string[],
    opts: Partial<Omit<CodeObjectDescriptor, "id" | "methods">> = {},
): CodeObjectDescriptor => ({
    id,
    methods: methods.map((m) => makeMethod(m)),
    scopeLevel: "instance",
    summary: `${id} namespace.`,
    ...opts,
});

const modelPrincipal = (
    instance: string,
    requestId: string,
    extra: { allowedExtensions?: string[]; workspace?: string } = {},
) => ({
    audience: "model" as const,
    instance,
    localOwner: false,
    requestId,
    ...extra,
});

const mockBox = (name: string, modelExtensions: string[]) =>
    ({
        config: {
            enabled: true,
            mcpEnabled: true,
            modelExtensions,
            name,
            remoteAcl: [],
            securityMode: "workspace",
            transport: "local",
        },
        snapshot: { daemonState: "ready", ready: true },
    }) as never;

test("emitCodeModeLarkGrammar generates llguidance-safe island grammar without lookahead", () => {
    const grammar = emitCodeModeLarkGrammar([
        makeDesc("instance", ["list"], { callable: true, scopeLevel: "control" }),
        makeDesc("bash", ["run"]),
        makeDesc("computer", ["windows", "observe"], { callable: true }),
        makeDesc("mcp", ["list"], { callable: true, scopeLevel: "control" }),
    ]);

    assert.doesNotMatch(grammar, /\(\?[=!<]/u);
    assert.match(grammar, /"bash" WS\? "\." WS\? \("help" \| "run"\) WS\? "\("/u);
    assert.match(
        grammar,
        /"computer" WS\? \( "\(" \| "\." WS\? \("help" \| "observe" \| "windows"\) WS\? "\(" \)/u,
    );
    assert.match(grammar, /"mcp" WS\? \( "\(" \| "\." WS\? \("help" \| "list"\) WS\? "\(" \)/u);
    assert.match(grammar, /"instance" WS\? \( "\(" balanced_parens "\)"/u);
    assert.doesNotMatch(grammar, /^instance_handle_builtin:.*"help"/mu);

    const identMatch = grammar.match(/^OTHER_IDENT: \/(.+)\/$/mu);
    assert.ok(identMatch?.[1]);
    const otherIdent = new RegExp(`^(?:${identMatch[1]})$`, "u");
    assert.equal(otherIdent.test("devshell"), false);
    const allowed = [
        "d",
        "D",
        "Date",
        "DataView",
        "Document",
        "Devshell",
        "DEVSHELL",
        "de",
        "dError",
        "dev",
        "deValue",
        "devs",
        "devServer",
        "devsh",
        "devsHost",
        "devshe",
        "devshEnv",
        "devshel",
        "devsheList",
        "devshelLog",
        "devshell2",
        "devshell_api",
        "my_devshell",
        "desktop",
        "const",
        "await",
        "$var",
    ];
    for (const token of allowed)
        assert.equal(otherIdent.test(token), true, `expected OTHER_IDENT to match ${token}`);

    const firstOtherMatch = grammar.match(/^FIRST_OTHER: \/(.+)\/$/mu);
    assert.ok(firstOtherMatch?.[1]);
    const firstOther = new RegExp(`^(?:${firstOtherMatch[1]})$`, "u");
    assert.equal(firstOther.test("`"), false);
    assert.equal(firstOther.test("("), true);
    assert.equal(firstOther.test("{"), true);
});

test("CodeService.larkGrammar is global and byte-stable while discovery and runtime enforce per-instance visibility", async () => {
    let browserEnabledOnCliBox = true;
    const descriptors: CodeObjectDescriptor[] = [
        makeDesc("bash", ["run"]),
        makeDesc("browser", ["open"], {
            callable: true,
            extensionId: "browser",
            handleMethods: [makeMethod("snapshot")],
            requiresWorkspace: false,
        }),
    ];
    const provider: CodeObjectProvider = {
        describe: (_p, instance) =>
            descriptors.filter(
                (d) => d.id !== "browser" || instance !== "cli-box" || browserEnabledOnCliBox,
            ),
        describeGlobal: () => descriptors,
        invoke: async (objectId, method) => ({ invoked: `${objectId}.${method}` }),
        invokeHandle: async (objectId, handleId, method) => ({
            handleId,
            invoked: `${objectId}.${method}`,
        }),
        openHandle: async () => "h-browser-1",
        owns: (id) => id === "bash" || id === "browser",
    };

    const code = new CodeService({ providers: [provider] });
    const grammarBefore = code.larkGrammar();
    assert.match(
        grammarBefore,
        /"browser" WS\? \( "\(" \| "\." WS\? \("help" \| "open"\) WS\? "\(" \)/u,
    );
    assert.doesNotMatch(grammarBefore, /"opne"/u);
    assert.deepEqual(
        code.describe(
            { instance: "cli-box" },
            modelPrincipal("cli-box", "r-before", { allowedExtensions: ["browser"] }),
        ).namespaces,
        ["bash", "browser"],
    );

    browserEnabledOnCliBox = false;
    assert.equal(code.larkGrammar(), grammarBefore);
    assert.deepEqual(
        code.describe(
            { instance: "cli-box" },
            modelPrincipal("cli-box", "r-after", { allowedExtensions: ["browser"] }),
        ).namespaces,
        ["bash"],
    );
    assert.deepEqual(
        code.describe(
            { instance: "gui-box" },
            modelPrincipal("gui-box", "r-restricted", { allowedExtensions: [] }),
        ).namespaces,
        ["bash"],
    );
    assert.equal(code.larkGrammar(), grammarBefore);

    browserEnabledOnCliBox = true;
    let firstInvoke = true;
    const liveCode = new CodeService({
        providers: [
            {
                ...provider,
                openHandle: async () => "h-browser-live",
                invokeHandle: async (objectId, handleId, method) => {
                    if (firstInvoke) {
                        firstInvoke = false;
                        browserEnabledOnCliBox = false;
                    }
                    return { handleId, invoked: `${objectId}.${method}` };
                },
            },
        ],
    });
    const evalResult = await liveCode.eval(
        {
            source: `
                const page = await devshell.browser("tab-1");
                const first = await page.snapshot({});
                let secondError = null;
                try { await page.snapshot({}); } catch (err) { secondError = String(err && err.message ? err.message : err); }
                return { first, secondError };
            `,
        },
        {
            principal: modelPrincipal("cli-box", "r-handle-revoke", {
                allowedExtensions: ["browser"],
                workspace: "/workspace",
            }),
        },
    );
    const evalValue = evalResult.value as {
        first?: { handleId: string; invoked: string };
        secondError?: string;
    };
    assert.deepEqual(evalValue.first, { handleId: "h-browser-live", invoked: "browser.snapshot" });
    assert.match(String(evalValue.secondError), /not available in this session/u);

    const listeners = new Set<() => void>();
    const registry = new InstanceRegistry([
        mockBox("gui-box", ["browser"]),
        mockBox("cli-box", []),
    ]);
    const toolRegistry = new ToolCallRegistryState();
    const stop = installCodeTools(
        code,
        registry,
        {
            onChange: (listener) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
        },
        toolRegistry,
    );
    try {
        const metaOf = (box: string) =>
            (
                toolRegistry.get(box, codeEvalToolName)?.definition._meta as
                    { devshell?: { code?: { openaiLarkGrammar?: string } } } | undefined
            )?.devshell?.code?.openaiLarkGrammar;
        const guiGrammar = metaOf("gui-box");
        assert.ok(guiGrammar);
        assert.equal(guiGrammar, metaOf("cli-box"));
        assert.equal(guiGrammar, grammarBefore);

        const revBefore = toolRegistry.revision("cli-box");
        for (const listener of listeners) listener();
        assert.equal(toolRegistry.revision("cli-box"), revBefore);
    } finally {
        stop();
    }
});

test("real ToolCallRegistryState + ToolCallCodeObjectProvider keeps Lark CFG byte-identical when the sole Worker disconnects or detaches", () => {
    const toolRegistry = new ToolCallRegistryState();
    const endpoint = new Endpoint({ host: "solo-worker" });
    const makeTool = (name: string, description: string): ToolDefinition => ({
        description,
        group: "file",
        inputSchema: { type: "object" },
        name,
        outputSchema: { type: "object" },
        requiredCapabilities: [],
    });
    let workerTools: ToolDefinition[] = [
        makeTool("file_glob", "Glob files."),
        makeTool("file_read", "Read file."),
    ];
    const toolChangeListeners = new Set<() => void>(),
        instanceChangeListeners = new Set<() => void>();
    const workerInstance = {
        config: { mcpEnabled: true, name: "solo-worker" },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: () => () => {},
            registerReview: () => () => {},
        },
        toolDefinitions: {
            list: () => workerTools,
            onChange: (l: () => void) => {
                toolChangeListeners.add(l);
                return () => toolChangeListeners.delete(l);
            },
            register: () => ({ dispose() {}, replace() {} }),
        },
    };
    let activeInstances = [workerInstance];
    const unbind = toolRegistry.bind({
        changes: {
            onChange: (l) => {
                instanceChangeListeners.add(l);
                return () => instanceChangeListeners.delete(l);
            },
        },
        instances: { list: () => activeInstances as never, onAdding: () => () => {} },
    });
    try {
        const code = new CodeService({
            providers: [new ToolCallCodeObjectProvider({ endpoint, toolRegistry })],
        });
        const principal = modelPrincipal("solo-worker", "r-worker-online");
        const grammarOnline = code.larkGrammar();
        assert.match(
            grammarOnline,
            /"file" WS\? "\." WS\? \("glob" \| "help" \| "read"\) WS\? "\("/u,
        );
        assert.deepEqual(code.describe({ instance: "solo-worker" }, principal).namespaces, [
            "file",
        ]);

        workerTools = [];
        for (const listener of toolChangeListeners) listener();
        assert.equal(code.larkGrammar(), grammarOnline);
        assert.deepEqual(code.describe({ instance: "solo-worker" }, principal).namespaces, []);

        activeInstances = [];
        for (const listener of instanceChangeListeners) listener();
        assert.equal(code.larkGrammar(), grammarOnline);
    } finally {
        unbind();
        endpoint.close();
    }
});
