import assert from "node:assert/strict";
import test from "node:test";

import { Endpoint, type ToolDefinition } from "@portable-devshell/shared";

import { emitCodeModeLarkGrammar } from "../../../src/code/schema/LarkGrammarEmitter.js";
import { CodeService } from "../../../src/code/Service.js";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.js";
import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../src/code/Api.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.js";

test("emitCodeModeLarkGrammar generates llguidance-safe island grammar without lookahead", () => {
    const descriptors: CodeObjectDescriptor[] = [
        {
            callable: true,
            id: "instance",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "list",
                    summary: "List instances.",
                },
            ],
            scopeLevel: "control",
            summary: "Instance namespace.",
        },
        {
            id: "bash",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "run",
                    summary: "Run shell.",
                },
            ],
            scopeLevel: "instance",
            summary: "Bash namespace.",
        },
        {
            callable: true,
            id: "computer",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "windows",
                    summary: "List windows.",
                },
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "observe",
                    summary: "Observe AT-SPI tree.",
                },
            ],
            scopeLevel: "instance",
            summary: "Computer namespace.",
        },
        {
            callable: true,
            id: "mcp",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "list",
                    summary: "List MCP profiles.",
                },
            ],
            scopeLevel: "control",
            summary: "MCP namespace.",
        },
    ];

    const grammar = emitCodeModeLarkGrammar(descriptors);

    // Must not use PCRE lookahead/lookbehind unsupported by OpenAI llguidance.
    assert.doesNotMatch(grammar, /\(\?[=!<]/u);

    // Must constrain instance and control members accurately.
    assert.match(grammar, /"bash" WS\? "\." WS\? \("help" \| "run"\) WS\? "\("/u);
    assert.match(
        grammar,
        /"computer" WS\? \( "\(" \| "\." WS\? \("help" \| "observe" \| "windows"\) WS\? "\(" \)/u,
    );
    assert.match(
        grammar,
        /"mcp" WS\? \( "\(" \| "\." WS\? \("help" \| "list"\) WS\? "\(" \)/u,
    );
    assert.match(grammar, /"instance" WS\? \( "\(" balanced_parens "\)"/u);

    assert.doesNotMatch(grammar, /^instance_handle_builtin:.*"help"/mu);

    // Verify OTHER_IDENT DFA matches all identifiers except exact "devshell".
    const identMatch = grammar.match(/^OTHER_IDENT: \/(.+)\/$/mu);
    assert.ok(identMatch?.[1]);
    const otherIdent = new RegExp(`^(?:${identMatch[1]})$`, "u");
    assert.equal(otherIdent.test("devshell"), false);
    for (const allowed of [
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
    ]) {
        assert.equal(otherIdent.test(allowed), true, `expected OTHER_IDENT to match ${allowed}`);
    }

    // Verify FIRST_OTHER rejects opening markdown code fence backtick.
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
        {
            id: "bash",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "run",
                    summary: "Run command.",
                },
            ],
            scopeLevel: "instance",
            summary: "Bash",
        },
        {
            callable: true,
            extensionId: "browser",
            handleMethods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "snapshot",
                    summary: "Snapshot page.",
                },
            ],
            id: "browser",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { type: "object" },
                    name: "open",
                    summary: "Open URL.",
                },
            ],
            requiresWorkspace: false,
            scopeLevel: "instance",
            summary: "Browser",
        },
    ];
    const provider: CodeObjectProvider = {
        describe: (_principal, instance) =>
            descriptors.filter(
                (descriptor) =>
                    descriptor.id !== "browser" ||
                    instance !== "cli-box" ||
                    browserEnabledOnCliBox,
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

    // 1. Global Lark CFG is independent of instance state and byte-identical after disabling browser.
    const grammarBefore = code.larkGrammar();
    assert.match(
        grammarBefore,
        /"browser" WS\? \( "\(" \| "\." WS\? \("help" \| "open"\) WS\? "\(" \)/u,
    );
    assert.doesNotMatch(grammarBefore, /"opne"/u);

    const modelBefore = code.describe(
        { instance: "cli-box" },
        {
            allowedExtensions: ["browser"],
            audience: "model",
            instance: "cli-box",
            localOwner: false,
            requestId: "r-before",
        },
    );
    assert.deepEqual(modelBefore.namespaces, ["bash", "browser"]);

    // Disable browser on cli-box: CFG stays byte-identical, Model discovery removes browser.
    browserEnabledOnCliBox = false;
    const grammarAfter = code.larkGrammar();
    assert.equal(grammarAfter, grammarBefore);

    const modelAfter = code.describe(
        { instance: "cli-box" },
        {
            allowedExtensions: ["browser"],
            audience: "model",
            instance: "cli-box",
            localOwner: false,
            requestId: "r-after",
        },
    );
    assert.deepEqual(modelAfter.namespaces, ["bash"]);

    // Model with restricted allowedExtensions also hides browser in discovery while CFG stays unchanged.
    const restrictedDiscovery = code.describe(
        { instance: "gui-box" },
        {
            allowedExtensions: [],
            audience: "model",
            instance: "gui-box",
            localOwner: false,
            requestId: "r-restricted",
        },
    );
    assert.deepEqual(restrictedDiscovery.namespaces, ["bash"]);
    assert.equal(code.larkGrammar(), grammarBefore);

    // 2. Runtime invocation and mid-session handle revalidation fail when browser is disabled.
    browserEnabledOnCliBox = true;
    let firstInvoke = true;
    const revokingProvider: CodeObjectProvider = {
        ...provider,
        openHandle: async () => "h-browser-live",
        invokeHandle: async (objectId, handleId, method) => {
            if (firstInvoke) {
                firstInvoke = false;
                browserEnabledOnCliBox = false;
            }
            return { handleId, invoked: `${objectId}.${method}` };
        },
    };
    const liveCode = new CodeService({ providers: [revokingProvider] });
    const evalResult = await liveCode.eval(
        {
            source: `
                const page = await devshell.browser("tab-1");
                const first = await page.snapshot({});
                let secondError = null;
                try {
                    await page.snapshot({});
                } catch (err) {
                    secondError = String(err && err.message ? err.message : err);
                }
                return { first, secondError };
            `,
        },
        {
            principal: {
                allowedExtensions: ["browser"],
                audience: "model",
                instance: "cli-box",
                localOwner: false,
                requestId: "r-handle-revoke",
                workspace: "/workspace",
            },
        },
    );
    const evalValue = evalResult.value as {
        first?: { handleId: string; invoked: string };
        secondError?: string;
    };
    assert.deepEqual(evalValue.first, {
        handleId: "h-browser-live",
        invoked: "browser.snapshot",
    });
    assert.match(
        String(evalValue.secondError),
        /not available in this session/u,
    );

    // 3. installCodeTools projects one shared byte-identical global grammar across all exposed instances.
    const listeners = new Set<() => void>();
    const registry = new InstanceRegistry([
        {
            config: {
                enabled: true,
                mcpEnabled: true,
                modelExtensions: ["browser"],
                name: "gui-box",
                remoteAcl: [],
                securityMode: "workspace",
                transport: "local",
            } as never,
            snapshot: { daemonState: "ready", ready: true } as never,
        } as never,
        {
            config: {
                enabled: true,
                mcpEnabled: true,
                modelExtensions: [],
                name: "cli-box",
                remoteAcl: [],
                securityMode: "workspace",
                transport: "local",
            } as never,
            snapshot: { daemonState: "ready", ready: true } as never,
        } as never,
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
        const guiMeta = toolRegistry.get("gui-box", codeEvalToolName)?.definition
            ._meta as
            | { devshell?: { code?: { openaiLarkGrammar?: string } } }
            | undefined;
        const cliMeta = toolRegistry.get("cli-box", codeEvalToolName)?.definition
            ._meta as
            | { devshell?: { code?: { openaiLarkGrammar?: string } } }
            | undefined;
        assert.ok(guiMeta?.devshell?.code?.openaiLarkGrammar);
        assert.equal(
            guiMeta.devshell.code.openaiLarkGrammar,
            cliMeta?.devshell?.code?.openaiLarkGrammar,
        );
        assert.equal(guiMeta.devshell.code.openaiLarkGrammar, grammarBefore);

        // Triggering instance change without changing global catalog keeps revision stable.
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
    let workerTools: ToolDefinition[] = [
        {
            description: "Glob files.",
            group: "file",
            inputSchema: { type: "object" },
            name: "file_glob",
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
        {
            description: "Read file.",
            group: "file",
            inputSchema: { type: "object" },
            name: "file_read",
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
    ];
    const toolChangeListeners = new Set<() => void>();
    const instanceChangeListeners = new Set<() => void>();
    const noopRegistration = { dispose() {}, replace() {} };
    const workerInstance = {
        config: { mcpEnabled: true, name: "solo-worker" },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: () => () => {},
            registerReview: () => () => {},
        },
        toolDefinitions: {
            list: () => workerTools,
            onChange: (listener: () => void) => {
                toolChangeListeners.add(listener);
                return () => toolChangeListeners.delete(listener);
            },
            register: () => noopRegistration,
        },
    };
    let activeInstances = [workerInstance];
    const unbind = toolRegistry.bind({
        changes: {
            onChange: (listener) => {
                instanceChangeListeners.add(listener);
                return () => instanceChangeListeners.delete(listener);
            },
        },
        instances: {
            list: () => activeInstances as never,
            onAdding: () => () => {},
        },
    });
    try {
        const provider = new ToolCallCodeObjectProvider({
            endpoint,
            toolRegistry,
        });
        const code = new CodeService({ providers: [provider] });
        const modelPrincipal = {
            audience: "model" as const,
            instance: "solo-worker",
            localOwner: false,
            requestId: "r-worker-online",
        };

        const grammarOnline = code.larkGrammar();
        assert.match(grammarOnline, /"file" WS\? "\." WS\? \("glob" \| "help" \| "read"\) WS\? "\("/u);
        assert.deepEqual(
            code.describe({ instance: "solo-worker" }, modelPrincipal).namespaces,
            ["file"],
        );

        // Simulate Worker going offline (handleReadyChanged(false) clears worker toolDefinitions).
        workerTools = [];
        for (const listener of toolChangeListeners) listener();

        const grammarOffline = code.larkGrammar();
        assert.equal(grammarOffline, grammarOnline);
        assert.deepEqual(
            code.describe({ instance: "solo-worker" }, modelPrincipal).namespaces,
            [],
        );

        // Simulate last instance detaching completely: global CFG STILL remains byte-identical!
        activeInstances = [];
        for (const listener of instanceChangeListeners) listener();
        assert.equal(code.larkGrammar(), grammarOnline);
    } finally {
        unbind();
        endpoint.close();
    }
});
