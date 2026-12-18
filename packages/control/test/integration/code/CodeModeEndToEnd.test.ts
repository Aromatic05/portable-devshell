import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import {
    createToolCallRuntime,
    normalizeConfigDraft,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { createControlCodeObjectProvider } from "../../../src/code/Public.js";
import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { ObjectRegistry } from "../../../src/object/Public.js";
import { createCoreConfigRegistry } from "../../../src/config/domain/Registry.js";
import { ExtensionConfigControl } from "../../../src/extension/api/cap/config/index.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { createExtensionRuntime } from "../../../src/extension/index.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { createToolCallRegistry } from "../../../src/toolcall/index.js";

const extensionDistDir = (name: string, subpath = "dist/builtin") =>
    fileURLToPath(new URL(`../../../../../extensions/${name}/${subpath}`, import.meta.url));

test("Code Mode natively loads and invokes builtin extension capability.objects end-to-end", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-code-e2e-"));
    const scanDir = join(home, "workspace");
    const extensions = createExtensionRuntime({
        instanceRuntime: () => {
            throw new Error("unused in code e2e test");
        },
        instances: new InstanceRegistry([]),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
    });
    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    for (const id of ["artifact", "skill", "recall", "secret"] as const) {
        await extensions.installBuiltin(id, extensionDistDir(id));
    }

    const listed: string[] = [];
    const code = new CodeService({
        providers: [
            new CodeExtensionObjectService(
                extensions,
                () =>
                    ({
                        list: (ctxId: string) => {
                            listed.push(ctxId);
                            return [];
                        },
                    }) as never,
            ),
        ],
    });
    const principal = {
        audience: "native" as const,
        instance: "local",
        localOwner: true,
        requestId: "req-e2e",
        workingDirectory: home,
        workspace: scanDir,
    };

    const secrets = await code.eval(
        { source: "devshell.secret.list()" },
        {
            principal: {
                audience: "model",
                ctxId: "ctx-code",
                instance: "local",
                localOwner: false,
                requestId: "list",
            },
        },
    );
    assert.deepEqual(secrets.value, { secrets: [] });
    assert.deepEqual(listed, ["ctx-code"]);

    const described = code.describe({}, principal);
    for (const ns of ["artifact", "recall", "secret", "skill"]) {
        assert.ok(
            described.namespaces.includes(ns),
            `expected namespace ${ns} in ${JSON.stringify(described.namespaces)}`,
        );
    }
    for (const target of ["secret", "secret.delete"]) {
        const { dts } = code.describe({ target }, principal);
        const file = ts.createSourceFile("code.d.ts", dts, ts.ScriptTarget.Latest);
        const program = ts.createProgram(
            [file.fileName],
            { noLib: true, types: [] },
            { ...ts.createCompilerHost({}), getSourceFile: () => file },
        );
        assert.deepEqual(
            program.getSyntacticDiagnostics().map((e) => e.messageText),
            [],
        );
        assert.match(dts, /\bdelete\b/u);
    }
    const artifactDts = code.describe({ target: "artifact" }, principal).dts;
    for (const re of [
        /declare namespace devshell\.artifact/u,
        /function shares\(/u,
        /function transfer\(/u,
    ])
        assert.match(artifactDts, re);

    await writeFile(join(home, "clean.txt"), "hello world\n", "utf8");
    const result = await code.eval(
        {
            source: `
                const [skills, scan, recallHelp] = await Promise.all([
                    devshell.skill.list({ workspace: ${JSON.stringify(scanDir)} }),
                    devshell.secret.scan({ directory: ${JSON.stringify(home)} }),
                    Promise.resolve(devshell.help("recall")),
                ]);
                return { hasSkillArray: Array.isArray(skills.skills), findings: scan.findings.length, recallHelpHasCalls: recallHelp.includes("function calls(") };
            `,
            workingDirectory: home,
        },
        { principal },
    );
    assert.deepEqual(result.value, { findings: 0, hasSkillArray: true, recallHelpHasCalls: true });
    assert.equal(result.meta.toolCalls, 2);
});

test("Code Mode loads computer and browser extensions, emits dynamic devshell.* Lark CFG, and invokes devshell.computer without a workspace", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-computer-code-e2e-"));
    const definitions: ToolDefinition[] = [];
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined) throw new Error("no execute");
                return (await request.execute(
                    request.callId,
                    request.value.payload,
                    request.value,
                )) as JsonValue;
            },
        }),
    });
    const fakeInstance = {
        config: {
            mcpEnabled: true,
            modelExtensions: ["browser", "computer"],
            name: "desktop-a",
            provider: "local",
        },
        toolCallHooks: toolRuntime.hooks,
        toolDefinitions: {
            list: () => definitions,
            register: (next: readonly ToolDefinition[]) => {
                definitions.push(...next);
                return {
                    dispose: () => {
                        definitions.length = 0;
                    },
                    replace: (updated: readonly ToolDefinition[]) => {
                        definitions.length = 0;
                        definitions.push(...updated);
                    },
                };
            },
        },
    };
    const instances = new InstanceRegistry([fakeInstance as never]);
    const configRegistry = createCoreConfigRegistry(),
        objectRegistry = new ObjectRegistry(),
        defaultConfig = normalizeConfigDraft({});
    const extensions = createExtensionRuntime({
        configFactory: ({ declaration, extensionId, generation, stateDirectory }) =>
            new ExtensionConfigControl({
                declaration,
                extensionId,
                generation,
                objectRegistry,
                mutationRunner: { runExclusive: async <T>(op: () => Promise<T>) => await op() },
                readCoreConfig: () => defaultConfig,
                registry: configRegistry,
                stateDirectory,
                updateCoreConfig: async () => undefined,
            }),
        configRegistry,
        instanceRuntime: () => {
            throw new Error("unused worker spawn for status/profiles");
        },
        instances,
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
    });
    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    for (const id of ["browser", "computer"] as const) {
        await extensions.control.install(extensionDistDir(id, "dist"));
        await extensions.control.enable(id);
    }

    const code = new CodeService({
        instances,
        providers: [
            createControlCodeObjectProvider({ endpoint: {} as never, instances }),
            new CodeExtensionObjectService(extensions),
        ],
    });
    const principal = {
        allowedExtensions: ["browser", "computer"],
        audience: "model" as const,
        instance: "desktop-a",
        localOwner: false,
        requestId: "req-computer-e2e",
    };

    const described = code.describe({}, principal);
    assert.ok(
        described.namespaces.includes("computer") && described.namespaces.includes("browser"),
    );
    const computerDts = code.describe({ target: "computer" }, principal).dts;
    for (const re of [
        /declare namespace devshell\.computer/u,
        /interface ComputerHandle/u,
        /function observe\(/u,
        /function act\(/u,
        /function screenshot\(/u,
        /function status\(/u,
    ]) {
        assert.match(computerDts, re);
    }
    const browserDts = code.describe({ target: "browser" }, principal).dts;
    for (const re of [
        /declare namespace devshell\.browser/u,
        /interface BrowserHandle/u,
        /function open\(/u,
        /function snapshot\(/u,
    ]) {
        assert.match(browserDts, re);
    }

    const grammar = code.larkGrammar();
    assert.doesNotMatch(grammar, /\(\?[=!<]/u);
    for (const token of ['"computer"', '"browser"', '"observe"', '"screenshot"', '"snapshot"'])
        assert.ok(grammar.includes(token));

    const changes = new ObjectRegistry(),
        toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    t.after(() => {
        uninstall();
        unbind();
    });
    const evalTool = definitions.find((tool) => tool.name === codeEvalToolName);
    assert.ok(evalTool, "expected code_eval tool to be installed");
    const metaGrammar = (
        evalTool._meta as { devshell?: { code?: { openaiLarkGrammar?: string } } } | undefined
    )?.devshell?.code?.openaiLarkGrammar;
    assert.equal(typeof metaGrammar, "string");
    for (const token of ['"computer"', '"browser"', '"observe"'])
        assert.ok(metaGrammar!.includes(token));

    const modelResult = await code.eval(
        {
            source: `
                const [statusDirect, profiles, computerHelp, browserHelp] = await Promise.all([
                    devshell.computer.status(),
                    devshell.browser.profiles(),
                    Promise.resolve(devshell.help("computer")),
                    Promise.resolve(devshell.help("browser")),
                ]);
                return {
                    browserHelpHasOpen: browserHelp.includes("function open("),
                    computerHelpHasObserve: computerHelp.includes("function observe("),
                    profilesIsArray: Array.isArray(profiles),
                    statusDirectMode: statusDirect.controlMode,
                    statusDirectRevision: statusDirect.revision,
                    statusDirectViewers: statusDirect.viewers,
                };
            `,
        },
        { principal },
    );
    assert.deepEqual(modelResult.value, {
        browserHelpHasOpen: true,
        computerHelpHasObserve: true,
        profilesIsArray: true,
        statusDirectMode: "shared",
        statusDirectRevision: 0,
        statusDirectViewers: 0,
    });
    assert.equal(modelResult.meta.toolCalls, 2);

    await assert.rejects(
        code.eval({ source: 'devshell.browser({ profle: "work" }).source()' }, { principal }),
        /accepts a profile name/u,
    );
    await assert.rejects(
        code.eval({ source: "devshell.computer({ windowId: 42 }).observe()" }, { principal }),
        /windowId must be a non-empty string/u,
    );

    const nativeResult = await code.eval(
        {
            source: 'const status = await devshell.instance("desktop-a").computer.status(); return { mode: status.controlMode, revision: status.revision, viewers: status.viewers };',
        },
        {
            principal: {
                audience: "native",
                localOwner: true,
                requestId: "req-computer-native-e2e",
            },
        },
    );
    assert.deepEqual(nativeResult.value, { mode: "shared", revision: 0, viewers: 0 });
    assert.equal(nativeResult.meta.toolCalls, 1);
});
