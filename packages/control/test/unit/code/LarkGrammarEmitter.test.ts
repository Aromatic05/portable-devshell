import assert from "node:assert/strict";
import test from "node:test";

import { emitCodeModeLarkGrammar } from "../../../src/code/schema/LarkGrammarEmitter.js";
import { CodeService } from "../../../src/code/Service.js";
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

test("CodeService.larkGrammar and installCodeTools emit per-instance dynamic grammar filtered by allowedExtensions", () => {
    const provider: CodeObjectProvider = {
        describe: () => [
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
                extensionId: "computer",
                id: "computer",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: { type: "object" },
                        name: "observe",
                        summary: "Observe UI.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Computer",
            },
        ],
        invoke: async () => undefined,
        owns: (id) => id === "bash" || id === "computer",
    };

    const code = new CodeService({ providers: [provider] });
    const withComputer = code.larkGrammar(
        {
            allowedExtensions: ["computer"],
            audience: "model",
            instance: "gui-box",
            localOwner: false,
            requestId: "r1",
        },
        "gui-box",
    );
    const withoutComputer = code.larkGrammar(
        {
            allowedExtensions: [],
            audience: "model",
            instance: "cli-box",
            localOwner: false,
            requestId: "r2",
        },
        "cli-box",
    );
    assert.match(withComputer, /"computer"/u);
    assert.doesNotMatch(withoutComputer, /"computer"/u);

    const listeners = new Set<() => void>();
    const registry = new InstanceRegistry([
        {
            config: {
                enabled: true,
                mcpEnabled: true,
                modelExtensions: ["computer"],
                name: "gui-box",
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
        const reg = toolRegistry.get("gui-box", codeEvalToolName);
        const meta = reg?.definition._meta as
            | { devshell?: { code?: { openaiLarkGrammar?: string } } }
            | undefined;
        assert.ok(meta?.devshell?.code?.openaiLarkGrammar);
        assert.match(meta.devshell.code.openaiLarkGrammar, /"computer"/u);
        assert.match(meta.devshell.code.openaiLarkGrammar, /"bash"/u);
    } finally {
        stop();
    }
});
